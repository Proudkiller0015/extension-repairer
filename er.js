/**
 * ER - Extension Repairer
 * An emergency room for Bondage Club add-ons: when a game update removes or changes something an add-on
 * still uses, ER puts a compatible stand-in back so the add-on keeps working until its own update lands.
 *
 * Every fix checks the game first and only acts when the game is actually missing or broken, so fixes
 * switch themselves off once the game or the add-on catches up. Nothing here changes how the game talks
 * to the server, and nothing is sent anywhere.
 *
 * Open source: https://github.com/Proudkiller0015/extension-repairer (MIT). Type /er in a chat room for the chart.
 */
(function () {
	"use strict";

	/** ER's version; the loader always fetches the newest copy, so this is what players run. */
	const VERSION = "1.24.1";
	/** Where the source lives. */
	const REPO = "https://github.com/Proudkiller0015/extension-repairer";

	const w = /** @type {any} */ (window);
	// One ER per page; a newer copy that an older one handed over to (see below) may take its place.
	if (w.ER && w.ER.version && w.ER.handoverTo !== VERSION) return;

	/** Where the newest ER is published; GitHub Pages updates within a minute of a push. */
	const NEWEST = "https://proudkiller0015.github.io/extension-repairer/er.js";

	/** "1.10.0" > "1.9.2". @param {string} a @param {string} b */
	const newer = (a, b) => {
		const pa = a.split(".").map(Number);
		const pb = b.split(".").map(Number);
		for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
		return false;
	};

	/**
	 * One line on the chart per fix.
	 * @typedef {{ id: string, ext: string, title: string, why: string, patients: string[], selfCheck?: boolean, fixedIn?: string, status: "treated" | "healthy" | "failed" | "off", detail?: string }} ChartEntry
	 */

	/**
	 * The extensions ER has fixes for. `mods` are their ModSDK names; `tested` is the version ER's fixes were
	 * checked against. When the player runs a different version, that extension's fixes pause (its author may
	 * have fixed it) until ER is tested again, unless the player keeps them on.
	 * @type {Record<string, { label: string, mods?: string[], tested?: string | string[] }>}
	 */
	const EXTENSIONS = {
		game: { label: "Game changes (help every add-on)" },
		Echo: { label: "Echo's Clothing Mod", mods: ["服装拓展"], tested: ["1.136.5", "1.136.6", "1.136.7", "1.136.8"] },
		WCE: { label: "WCE", mods: ["WCE"], tested: "6.3.20" },
		BCX: { label: "BCX", mods: ["BCX"], tested: ["1.1.23", "1.1.24", "1.1.25"] },
		LSCG: { label: "LSCG", mods: ["LSCG"], tested: ["0.9.16", "0.9.19"] },
	};

	/** Where the player's choices are kept (per browser, read before login so fixes can start early). */
	const SETTINGS_KEY = "ER.settings";

	/**
	 * Per extension and per fix: "auto" (ER decides, the default), "on" (forced on, even while paused) or "off".
	 * A fix's own setting wins over its extension's.
	 * @typedef {"auto" | "on" | "off"} Mode
	 * @typedef {{ mode: Record<string, Mode>, notifyUpdates: boolean, badges: boolean }} Settings
	 */

	/** @returns {Settings} */
	function loadSettings() {
		try {
			const s = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
			/** @type {Record<string, Mode>} */
			const mode = {};
			for (const [k, v] of Object.entries(s.mode && typeof s.mode === "object" ? s.mode : {})) if (v === "on" || v === "off") mode[k] = v;
			return { mode, notifyUpdates: s.notifyUpdates !== false, badges: s.badges !== false };
		} catch {
			return { mode: {}, notifyUpdates: true, badges: true };
		}
	}

	/** @type {Settings} */
	const settings = loadSettings();

	function saveSettings() {
		try {
			localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
		} catch {
			// Storage full or blocked: the choice still holds until reload.
		}
	}

	/** @param {string} key @returns {Mode} */
	const modeOf = (key) => settings.mode[key] ?? "auto";

	/**
	 * The player's forced choice for a fix, if any: its own, else its extension's.
	 * @param {{ id: string, ext: string }} fix
	 * @returns {Mode}
	 */
	const forced = (fix) => (modeOf(fix.id) !== "auto" ? modeOf(fix.id) : modeOf(fix.ext));

	/**
	 * The version of an extension the player runs, once it has registered with ModSDK.
	 * @param {string} ext
	 * @returns {string | undefined}
	 */
	function installedVersion(ext) {
		const names = EXTENSIONS[ext]?.mods;
		if (!names) return undefined;
		const mod = (w.bcModSdk?.getModsInfo?.() ?? []).find((/** @type {any} */ m) => names.includes(m.name));
		return mod ? String(mod.version) : undefined;
	}

	/** "1.136.5-beta.2" and "1.136.5" are the same release. @param {string} v */
	const baseVersion = (v) => v.split(/[-+]/)[0];

	/**
	 * Why ER pauses an extension's fixes by itself, or null when it does not.
	 * @param {string} ext
	 * @returns {string | null}
	 */
	function pausedReason(ext) {
		const info = EXTENSIONS[ext];
		if (!info?.tested) return null;
		const v = installedVersion(ext);
		const tested = [info.tested].flat();
		if (!v || tested.some((t) => baseVersion(t) === baseVersion(v))) return null;
		return `${info.label} updated to ${v}; ER's fixes were tested with ${tested.join(" and ")}`;
	}

	/**
	 * The installed version of a fix's extension when that version fixed the problem itself (the fix's `fixedIn`),
	 * else null.
	 * @param {{ ext: string, fixedIn?: string }} fix
	 * @returns {string | null}
	 */
	function fixedByExtension(fix) {
		if (!fix.fixedIn) return null;
		const v = installedVersion(fix.ext);
		return v && !newer(fix.fixedIn, baseVersion(v)) ? v : null;
	}

	/**
	 * Whether a fix should act right now: the player's forced choice, else ER's own call.
	 * @param {{ id: string, ext: string, fixedIn?: string }} fix
	 */
	const active = (fix) => {
		const f = forced(fix);
		if (f !== "auto") return f === "on";
		if (fixedByExtension(fix)) return false;
		// A fix that checks for the problem itself every time keeps running when its extension updates: if the update
		// fixed the problem, the fix simply finds nothing to do.
		return !!fix.selfCheck || !pausedReason(fix.ext);
	};

	/** @type {ChartEntry[]} */
	const chart = [];

	/** The fix being set up, so hooks it adds can be switched off with it. @type {{ id: string, ext: string } | null} */
	let currentFix = null;

	/**
	 * Records the outcome of one fix.
	 * @param {Omit<ChartEntry, "status">} fix
	 * @param {ChartEntry["status"]} status
	 * @param {string} [detail]
	 */
	function note(fix, status, detail) {
		chart.push({ ...fix, status, detail });
	}

	/**
	 * Runs one fix and never lets it break the game or another fix.
	 * @param {Omit<ChartEntry, "status">} fix
	 * @param {() => boolean | string} treat Returns false when nothing needed doing, a string to add detail.
	 */
	function treat(fix, treat) {
		if (forced(fix) === "off") {
			note(fix, "off");
			return;
		}
		currentFix = fix;
		try {
			const res = treat();
			if (res === false) note(fix, "healthy");
			else note(fix, "treated", typeof res === "string" ? res : undefined);
		} catch (e) {
			note(fix, "failed", String((e && e.message) || e));
			console.warn(`[ER] ${fix.id} failed:`, e);
		} finally {
			currentFix = null;
		}
	}

	/**
	 * Puts a removed global back on window, unless the game (or another add-on) already has one.
	 * @param {string} name
	 * @param {PropertyDescriptor} descriptor
	 * @returns {boolean} Whether the stand-in was added.
	 */
	function standIn(name, descriptor) {
		if (name in w) return false;
		Object.defineProperty(w, name, { configurable: true, enumerable: true, ...descriptor });
		standIns.push(name);
		return true;
	}

	/** Names ER has put back, for the chart. @type {string[]} */
	const standIns = [];
	/** Inside ER's ActivityEffectFlat stand-in (activity-effect-flat), so the routing hook lets the call through. */
	let erInFlat = 0;

	/**
	 * Adds several stand-ins and reports how many were needed.
	 * @param {Record<string, PropertyDescriptor>} map
	 * @returns {false | string}
	 */
	function standIns_(map) {
		const added = Object.entries(map).filter(([n, d]) => standIn(n, d)).map(([n]) => n);
		return added.length ? `put back: ${added.join(", ")}` : false;
	}

	/**
	 * A plain variable stand-in that keeps whatever add-ons write into it.
	 * @param {unknown} value
	 * @returns {PropertyDescriptor}
	 */
	const variable = (value) => ({ value, writable: true });

	/**
	 * A stand-in function that does nothing and returns `ret`.
	 * @param {unknown} [ret]
	 * @returns {PropertyDescriptor}
	 */
	const noop = (ret) => ({ value: function () { return ret; }, writable: true });

	/**
	 * Reads one of the game's own globals, including `const`/`let` ones that are not on window.
	 * @param {() => any} read
	 * @returns {any}
	 */
	function game(read) {
		try {
			return read();
		} catch {
			return undefined;
		}
	}

	/**
	 * The game's release number (R134Beta1 -> 134), used where a check on the function itself would be fooled by
	 * other add-ons' ModSDK wrappers.
	 * @returns {number}
	 */
	const release = () => Number((/^R(\d+)/.exec(String(game(() => GameVersion))) || [])[1]) || 0;

	/**
	 * Whether the game says it is a test build (R135Alpha1, R136Beta2), read from its own version. Never from the
	 * address: test builds move, and a released version can sit at any address.
	 */
	const testBuild = () => /^R\d+(Alpha|Beta)/i.test(String(game(() => GameVersion)));

	/** ModSDK handle, made once the SDK is there. @type {any} */
	let sdk = null;

	/**
	 * Hooks a game function through ModSDK, so other add-ons' hooks on it keep working.
	 * @param {string} name A global, or a dotted path such as "ElementButton.CreateForActivity"
	 * @param {number} priority Higher runs first; ER's argument fixes run before everyone else.
	 * @param {(args: any[], next: (args: any[]) => any) => any} hook
	 * @returns {boolean}
	 */
	function hook(name, priority, hook) {
		if (!sdk || typeof name.split(".").reduce((/** @type {any} */ o, k) => o?.[k], w) !== "function") return false;
		const fix = currentFix;
		// Every call checks the player's switches and the auto-pause, so turning a fix off acts at once.
		sdk.hookFunction(name, priority, fix ? (/** @type {any[]} */ args, /** @type {(a: any[]) => any} */ next) => (active(fix) ? hook(args, next) : next(args)) : hook);
		return true;
	}

	// ---- Fixes that only need the game's scripts (run as early as possible, before other add-ons) ----

	/** The fixes that put removed globals back. */
	function standInFixes() {
		treat(
			{
				id: "room-space",
				ext: "game",
				title: "ChatRoomSpace / ChatRoomGame",
				why: "R134 removed them; the room's space and game now live in ChatRoomData and the lobby settings.",
				patients: ["ADCS", "WCE", "LSCG", "MBS", "BCT", "EBC", "MPA", "Themed", "ABCL", "CATS", "AFC", "FCM", "GGC", "Echo", "NotifyPlus", "Responsive (Legacy)", "SlimeBeep"],
			},
			() => {
				/** @type {string | undefined} */
				let space;
				/** @type {string | undefined} */
				let gameName;
				return standIns_({
					ChatRoomSpace: {
						get: () => game(() => ChatRoomData?.Space) ?? space ?? game(() => ChatSearchSpace) ?? "X",
						set: (v) => { space = v; },
					},
					ChatRoomGame: {
						get: () => game(() => ChatRoomData?.Game) ?? gameName ?? game(() => ChatSearchGame) ?? "",
						set: (v) => { gameName = v; },
					},
				});
			},
		);

		treat(
			{
				id: "activity-effect-flat",
				ext: "game",
				title: "ActivityEffectFlat (R135)",
				why: "R135 folded ActivityEffectFlat into ActivityEffect (a number instead of an activity is now a flat amount). Add-ons that hook it failed to start; BCTweaks stopped loading with an error screen. ER puts it back and sends the game's flat-amount calls through it, so their hooks still see them.",
				patients: ["BCTweaks (split orgasm arousal)"],
			},
			() => standIns_({
				ActivityEffectFlat: {
					value: function (/** @type {any[]} */ ...args) {
						erInFlat++;
						try {
							return w.ActivityEffect(args[0], args[1], Number(args[2]) || 0, args[3], args[4], args[5]);
						} finally {
							erInFlat--;
						}
					},
					writable: true,
				},
			}),
		);

		treat(
			{
				id: "info-sheet",
				ext: "game",
				title: "InformationSheetSecondScreen",
				why: "R134 rebuilt the profile sheet without its second page; add-ons that hook that page stopped loading.",
				patients: ["AFC", "FCM"],
			},
			() => standIns_({
				InformationSheetSecondScreen: variable(false),
				InformationSheetSecondScreenRun: noop(),
			}),
		);

		treat(
			{
				id: "online-profile",
				ext: "WCE",
				title: "OnlineProfileMode / OnlineProfileText*",
				why: "R134 moved the profile text into the OnlineProfile object.",
				patients: ["WCE"],
			},
			() => {
				const op = () => game(() => OnlineProfile);
				return standIns_({
					OnlineProfileMode: {
						get: () => (op()?.mode === "ownersNotes" ? "OwnersNotes" : "Description"),
						set: (v) => { game(() => OnlineProfileSetMode(v === "OwnersNotes" ? "ownersNotes" : "description")); },
					},
					OnlineProfileTextDesc: { get: () => op()?.description?.() ?? "", set: () => {} },
					OnlineProfileTextOwnersNotes: { get: () => op()?.ownersNotes?.() ?? "", set: () => {} },
					OnlineProfileNotesAvailable: { get: () => !!op()?.notesAvailable?.(), set: () => {} },
				});
			},
		);

		treat(
			{
				id: "room-admin",
				ext: "game",
				title: "ChatAdminVisibilityMode* / ChatAdminAccessMode* / ChatBlockItem*",
				why: "R134 rebuilt the room settings screen; these lists and indexes are gone.",
				patients: ["BC+", "KikiLink", "BCX"],
			},
			() => {
				const vis = game(() => ChatRoomVisibilityMode) ?? {};
				const acc = game(() => ChatRoomAccessMode) ?? {};
				const visLabels = Object.keys(vis);
				const accLabels = Object.keys(acc);
				return standIns_({
					ChatAdminVisibilityModeLabels: variable(visLabels),
					ChatAdminVisibilityModeValues: variable(visLabels.map((k) => vis[k])),
					ChatAdminVisibilityModeIndex: variable(0),
					ChatAdminAccessModeLabels: variable(accLabels),
					ChatAdminAccessModeValues: variable(accLabels.map((k) => acc[k])),
					ChatAdminAccessModeIndex: variable(0),
					ChatBlockItemEditable: variable(true),
					ChatBlockItemReturnScreen: variable(null),
				});
			},
		);

		treat(
			{
				id: "controller",
				ext: "game",
				title: "Controller* (gamepad support)",
				why: "R134 removed gamepad support; add-ons that still register gamepad areas crashed while drawing.",
				patients: ["BCT", "Themed", "ULTRAbc", "EBCH", "MoonCEBC"],
			},
			() => standIns_({
				ControllerIsActive: noop(false),
				ControllerIsEnabled: noop(false),
				ControllerAddActiveArea: noop(),
				ControllerClearAreas: noop(),
				ControllerStart: noop(),
				ControllerProcess: noop(),
				ControllerLoadMapping: noop(),
				ControllerSupportKeyDown: noop(false),
				ControllerActiveAreas: variable([]),
			}),
		);

		treat(
			{
				id: "helpers",
				ext: "game",
				title: "CommonConvertArrayToString / AssetParseDefaultColor / KidnapReturnFunction",
				why: "Small helpers R134 removed.",
				patients: ["any"],
			},
			() => standIns_({
				CommonConvertArrayToString: { value: (/** @type {unknown[]} */ arr) => arr.join(","), writable: true },
				AssetParseDefaultColor: {
					value: (/** @type {number} */ count, /** @type {string} */ fill, /** @type {unknown} */ color) => {
						const out = Array(count).fill(fill);
						if (typeof color === "string") out.fill(color);
						else if (Array.isArray(color)) color.slice(0, count).forEach((c, i) => (out[i] = c));
						return out;
					},
					writable: true,
				},
				KidnapReturnFunction: variable(""),
			}),
		);
	}

	// ---- Fixes that need ModSDK (argument adapters and the game bug fix) ----

	function hookFixes() {
		treat(
			{
				id: "fetch-request",
				selfCheck: true,
				ext: "Echo",
				title: "Add-on pictures failed to load (CommonFetch with a Request and options)",
				why: "R134's image loader calls CommonFetch(url, {headers}); add-ons that redirect pictures turn the url into a Request, and R134's CommonFetch refuses a Request together with options, so every redirected picture failed (Echo's hair, eyes, sleeves...).",
				patients: ["Echo", "any add-on that redirects game files"],
			},
			() => {
				if (typeof w.CommonFetch !== "function" || release() < 134) return false;
				// Lowest priority: runs last, after the add-on has swapped in its Request.
				hook("CommonFetch", -1000, (args, next) => {
					const [req, options] = args;
					if (!(req instanceof Request) || options == null) return next(args);
					const headers = new Headers(req.headers);
					for (const [k, v] of new Headers(options.headers ?? undefined)) if (!headers.has(k)) headers.set(k, v);
					return next([new Request(req, { headers })]);
				});
				return "redirected pictures load again";
			},
		);

		treat(
			{
				id: "bcx-curse-loop",
				// It reads what each curse holds from BCX itself, so a BCX update cannot make it wrong.
				selfCheck: true,
				ext: "BCX",
				title: "BCX curses on crafted items and clothing looped",
				why: "Since R133 the server sends crafted items back with only part of their craft data, and the game leaves a difficulty of 0 out of what it sends. A BCX curse keeps its own copy of the item: when that copy has the full craft (or a 0 the reload dropped), BCX sees a change after every reload, \"undoes all changes\", resends, and loops until BCX's protection switches the curse off or the server cuts the player off with ErrorRateLimited. ER asks BCX what each curse holds and, after a reload, gives the cursed item exactly that craft and difficulty, so BCX finds nothing to undo. It only touches items whose curse holds the same craft (same name, maker and description).",
				patients: ["BCX"],
			},
			() => {
				if (release() < 133 || typeof w.ServerAppearanceLoadFromBundle !== "function" || typeof w.ChatRoomSyncItem !== "function") return false;
				/** The keys a partial craft keeps. */
				const PARTIAL = ["Name", "MemberName", "MemberNumber", "Description", "Effects", "Private"];
				const same = (/** @type {unknown} */ a, /** @type {unknown} */ b) => (typeof w.CommonDeepEqual === "function" ? w.CommonDeepEqual(a, b) : JSON.stringify(a) === JSON.stringify(b));
				const copy = (/** @type {any} */ o) => (typeof w.CommonCloneDeep === "function" ? w.CommonCloneDeep(o) : JSON.parse(JSON.stringify(o)));
				const isObject = (/** @type {unknown} */ o) => o != null && typeof o === "object" && !Array.isArray(o);
				// The game fills in defaults on load (Effects: {}, Private: false), so missing and default count as equal.
				const norm = (/** @type {string} */ k, /** @type {any} */ v) => (v ?? (k === "Effects" ? {} : k === "Private" ? false : null));
				/** Two crafts are the same craft when the part the server keeps matches. @param {any} a @param {any} b */
				const sameCraft = (a, b) => isObject(a) && isObject(b) && PARTIAL.every((k) => same(norm(k, a[k]), norm(k, b[k])));
				/** @type {any} */
				let api = null;
				/** BCX's API for ER (BCX hands it to mods registered with ModSDK), once BCX is up. */
				const bcxApi = () => {
					if (api) return api;
					if (!w.BCX_Loaded || typeof w.bcx?.getModApi !== "function") return null;
					try {
						api = w.bcx.getModApi("ER");
					} catch {
						api = null;
					}
					return api;
				};
				/**
				 * Gives the player's cursed items what their curse holds: the curse's craft when it is the same craft, and
				 * the curse's difficulty of 0 when the reload dropped it.
				 * @param {string[]} [groups]
				 */
				const matchCurses = (groups) => {
					const bcx = bcxApi();
					if (!bcx || typeof bcx.getCurseInfo !== "function") return;
					for (const item of w.Player?.Appearance ?? []) {
						const group = item?.Asset?.Group?.Name;
						if (!group || (groups && !groups.includes(group))) continue;
						/** @type {any} */
						let curse = null;
						try {
							curse = bcx.getCurseInfo(group);
						} catch {
							continue;
						}
						if (!curse || !curse.active || curse.asset?.Name !== item.Asset.Name) continue;
						if (isObject(curse.craft) && sameCraft(curse.craft, item.Craft) && !same(curse.craft, item.Craft)) item.Craft = copy(curse.craft);
						if (curse.curseProperty && isObject(curse.property) && curse.property.Difficulty === 0) {
							if (!isObject(item.Property)) item.Property = {};
							if (!("Difficulty" in item.Property)) item.Property.Difficulty = 0;
						}
					}
				};
				// Full appearance reloads: the echo of the player's own appearance, room syncs, refreshes.
				hook("ServerAppearanceLoadFromBundle", 0, (args, next) => {
					const res = next(args);
					if (args[0] === w.Player && !args[4] && w.BCX_Loaded) {
						try {
							matchCurses();
						} catch (e) {
							// A curse we could not read is left to BCX.
						}
					}
					return res;
				});
				// One item changed by someone else (e.g. tightening the cursed collar).
				hook("ChatRoomSyncItem", 0, (args, next) => {
					const res = next(args);
					const data = args[0];
					const group = data?.Item?.Group;
					if (typeof group === "string" && data.Item.Target === w.Player?.MemberNumber && w.BCX_Loaded) {
						try {
							matchCurses([group]);
						} catch (e) {
							// A curse we could not read is left to BCX.
						}
					}
					return res;
				});
				return "cursed items get the craft and difficulty their BCX curse holds";
			},
		);

		treat(
			{
				id: "baseline-options",
				selfCheck: true,
				ext: "Echo",
				title: "Items with options in their baseline could not change options",
				why: "R134 merges a new option into the item keeping the old value; when an add-on puts its options in BaselineProperty (e.g. Echo's 标志纹饰), the old options always won.",
				patients: ["Echo", "any add-on item with BaselineProperty.TypeRecord"],
			},
			() => {
				const entry = game(() => PropertyData?.TypeRecord);
				// R133 merged options with its own PropertyUnion (new value wins); only R134's property system keeps the old one.
				if (release() < 134 || !entry || typeof entry._union !== "function" || typeof w.ExtendedItemSetProperty !== "function") return false;
				const merged = entry._union.call(entry, [{ a: 1 }, { a: 2 }]);
				if (!merged || merged.a !== 1) return false;
				hook("ExtendedItemSetProperty", 1000, (args, next) => {
					const [C, item, previousProperty, newProperty, push = false, refresh = true] = args;
					// Merge before the game refreshes (and possibly sends) the item, then refresh as asked.
					const res = next([C, item, previousProperty, newProperty, false, false]);
					const chosen = newProperty && newProperty.TypeRecord;
					if (item && item.Property && chosen && typeof chosen === "object") {
						item.Property.TypeRecord = { ...(item.Property.TypeRecord || {}), ...chosen };
					}
					if (refresh || push) w.CharacterRefresh(C, push, false);
					return res;
				});
				return "the chosen option wins again, like R133";
			},
		);

		treat(
			{
				id: "saved-settings",
				selfCheck: true,
				ext: "Echo",
				title: "Add-on item settings were lost when an outfit was saved or loaded",
				why: "R134 checks a loaded item's settings against the game's own list and drops every one it does not know (the code says 'ignore', but skipping means deleting). An add-on's own settings (e.g. AEE's Free Draw drawings, and the position, size and rotation of Echo's 渐变叠加 hair gradient) are never on that list, so they came back as the defaults after every relog and for everyone else in the room.",
				patients: ["AEE", "Echo", "any add-on item that stores its own settings"],
			},
			() => {
				if (release() < 134 || typeof w.ItemPropertiesValidate !== "function") return false;
				const known = (/** @type {string} */ key) => !!game(() => PropertyData?.[key]);
				// No probe: this runs before the game has loaded its items. It needs none either: it only puts back
				// what the game left out of its answer, so once the game keeps these itself it changes nothing.
				hook("ItemPropertiesValidate", 1000, (args, next) => {
					const res = next(args);
					const [properties, , options] = args;
					if (!res || !res.value || !properties || typeof properties !== "object" || Array.isArray(properties)) return res;
					const omit = new Set((options && options.omit) || []);
					for (const [key, value] of Object.entries(properties)) {
						// Only what the game has no rules for; everything it knows stays its decision.
						if (value === undefined || known(key) || omit.has(key) || key in res.value) continue;
						res.value[key] = value;
					}
					return res;
				});
				// The other direction: saving. R134 only bundles names on an "allowed" list (the game's own, plus what the
				// item's options and defaults name), so most add-on settings never even left the player: Echo's 身体论文
				// kept Text1 but lost Text2/Text3, AEE's Free Draw lost its drawing.
				if (typeof w.ItemPropertiesCompress === "function") {
					/** Items the game itself defines (Female3DCG's static list); everything else came from an add-on. */
					const vanilla = (/** @type {any} */ asset) => {
						const groups = game(() => AssetFemale3DCG);
						const g = Array.isArray(groups) ? groups.find((x) => x && x.Group === asset.Group.Name) : null;
						return !!g && (g.Asset || []).some((/** @type {any} */ x) => (typeof x === "string" ? x : x && x.Name) === asset.Name);
					};
					const NEVER = new Set([...(game(() => ValidationModifiableProperties) || []), "LockedBy", "LockMemberNumber", "LockMemberName"]);
					hook("ItemPropertiesCompress", 1000, (args, next) => {
						let out = next(args);
						const [item, options] = args;
						if (!item || !item.Property || typeof item.Property !== "object" || !item.Asset) return out;
						const omit = new Set((options && options.omit) || []);
						/** @type {boolean | undefined} */
						let isVanilla;
						for (const [key, value] of Object.entries(item.Property)) {
							if (value === undefined || omit.has(key) || NEVER.has(key)) continue;
							if (out && Object.prototype.hasOwnProperty.call(out, key)) continue;
							// Never anything big: an add-on that keeps a large value (AEE's drawing as picture data) out of
							// the appearance on purpose must not have it sent with every update.
							const size = JSON.stringify(value)?.length ?? 0;
							if (size > 1000 || (typeof value === "string" && value.startsWith("data:"))) continue;
							if (known(key)) {
								// The game's own names stay the game's decision on the game's own items.
								if ((isVanilla ??= vanilla(item.Asset))) continue;
								// On an add-on item, only plain values (Echo's text lines), never the game's structured ones.
								if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") continue;
							}
							out ??= {};
							out[key] = JSON.parse(JSON.stringify(value));
						}
						return out;
					});
				}
				return "add-on settings are saved and loaded, like R133";
			},
		);

		treat(
			{
				id: "layer-names",
				selfCheck: true,
				ext: "game",
				title: "Layering settings saved under an item's name were dropped",
				why: "The game keeps the Layering settings of a layer with no name under an empty name. Settings saved under the item's own name instead (e.g. Sword, MedicalInjector; MBS still names them that way) fail the game's check, so it drops their position, size, rotation or priority. ER hands that check a copy under the name it accepts, and never replaces a setting already saved there.",
				patients: ["MBS", "items with Layering settings saved under the item's name"],
			},
			() => {
				if (release() < 134 || typeof w.ItemPropertiesValidate !== "function") return false;
				const NAMED = ["OverridePriority", "LayerTranslationX", "LayerTranslationY", "LayerScaleX", "LayerScaleY", "LayerRotation"];
				/** Whether the game's own check keeps a value under this layer name. @param {string} prop @param {string} name @param {any} value @param {any} asset */
				const keeps = (prop, name, value, asset) => {
					const res = game(() => PropertyData[prop].validate({ [name]: value }, { asset }, undefined));
					return !!res && !!res.value && Object.prototype.hasOwnProperty.call(res.value, name);
				};
				/** The properties with those settings under the empty name, or null when nothing needs doing. @param {any} properties @param {any} asset */
				const renamed = (properties, asset) => {
					if (!properties || typeof properties !== "object" || !asset || !Array.isArray(asset.Layer)) return null;
					const name = asset.Name;
					let out = null;
					for (const prop of NAMED) {
						const value = properties[prop];
						if (!value || typeof value !== "object" || Array.isArray(value) || !Object.prototype.hasOwnProperty.call(value, name)) continue;
						// Only when it is clear which layer is meant: one layer with no name, and none with the item's name.
						const unnamed = asset.Layer.filter((/** @type {any} */ l) => l.Name == null).length;
						if (unnamed !== 1 || asset.Layer.some((/** @type {any} */ l) => l.Name === name)) return null;
						const { [name]: old, ...rest } = value;
						// The game decides: it has to refuse the item's name and take the empty one.
						if (keeps(prop, name, old, asset) || !keeps(prop, "", old, asset)) continue;
						out ??= { ...properties };
						out[prop] = rest[""] === undefined ? { ...rest, "": old } : rest;
					}
					return out;
				};
				// Before saved-settings (1000), so both work on the same copy.
				hook("ItemPropertiesValidate", 1001, (args, next) => {
					const fixed = renamed(args[0], args[1]);
					return next(fixed ? [fixed, ...args.slice(1)] : args);
				});
				return "settings under the item's name reach its unnamed layer";
			},
		);

		treat(
			{
				id: "activity-effect-flat-route",
				ext: "game",
				title: "Flat arousal amounts reach ActivityEffectFlat hooks (R135)",
				why: "With ActivityEffectFlat put back, the game itself never calls it any more on R135: it passes flat amounts (vibrators, stimulation events) straight to ActivityEffect. ER sends those calls through ActivityEffectFlat first, so an add-on hooked there (BCTweaks) still sees them, then on to the game's ActivityEffect.",
				patients: ["BCTweaks (split orgasm arousal)"],
			},
			() => {
				if (!standIns.includes("ActivityEffectFlat") || typeof w.ActivityEffect !== "function") return false;
				// Outermost, so no other add-on's ActivityEffect hook runs twice.
				hook("ActivityEffect", 1000000, (args, next) => (typeof args[2] === "number" && !erInFlat ? w.ActivityEffectFlat(...args) : next(args)));
				return "flat arousal goes through ActivityEffectFlat";
			},
		);

		treat(
			{
				id: "echo-wide-canvas",
				selfCheck: true,
				ext: "Echo",
				title: "Characters drawn far to the right with Echo (R135)",
				why: "Echo widens every character's picture to make room for wide clothes, then moves it back into place by editing DrawCharacter. R135 renamed a variable in that line (DrawCanvas is now destCanvas), so Echo's move-back no longer applies and everyone is drawn shifted right and too big. ER moves the picture back instead, only for pictures Echo widened; if Echo's own edit applies again, ER's stops matching and stands down.",
				patients: ["Echo's Clothing Mod (every character's position)"],
			},
			() => {
				const draw = w.DrawCharacter;
				const LINE = "DrawImageEx(Canvas, destCanvas, X + XOffset * Zoom";
				if (release() < 135 || !sdk || typeof draw !== "function") return false;
				// Once another add-on hooks DrawCharacter the function is a short wrapper with no source to read (most
				// players have several that do), so a wrapper is let through: patchFunction only edits the real line
				// and does nothing when it is not there (Echo's own edit applies, or Echo is not loaded).
				const text = String(draw);
				if (!text.includes(LINE) && text.includes("DrawImageEx")) return false;
				const fix = currentFix;
				// How far the picture has to move back: Echo's widened pictures are 1000 wide, 250 extra on each side.
				w.__erEchoCanvasShift = (/** @type {any} */ canvas, /** @type {number} */ heightRatio) => (active(fix) && canvas && canvas.width >= 1000 ? 500 * heightRatio : 0);
				sdk.patchFunction("DrawCharacter", { [LINE]: "DrawImageEx(Canvas, destCanvas, X + (XOffset - (globalThis.__erEchoCanvasShift?.(Canvas, HeightRatio) ?? 0)) * Zoom" });
				return "characters widened by Echo are drawn in place on R135";
			},
		);

		treat(
			{
				id: "activity-blocked-target",
				ext: "game",
				title: "Activity menu breaks on add-on activities that use an item (R135)",
				why: "R135 lets an activity that needs an item (\"Needs-...\") say which of several stacked items it reaches with a new BlockedItemTarget field. The game's own activities all set it, but when it is missing the game falls back to a value it doesn't know and throws, so one add-on activity of that kind (LSCG's Tie Up, Slap, Splash Face...) breaks the activity list for the zone. ER gives such activities what R134 did: items in a blocked slot are skipped. If the game learns to handle a missing value (R135 Beta 2 does), ER stands down and leaves the choice to the game.",
				patients: ["LSCG (item activities)", "any add-on activity that needs an item"],
			},
			() => {
				const resolve = w.ActivityResolveBlockedItemTarget;
				if (release() < 135 || !sdk || typeof resolve !== "function" || String(resolve).includes('case "strictBlock"')) return false;
				// Ask the game itself: R135 Beta 2 falls back to "outerStrict", a value it handles, so a missing field no
				// longer throws and ER stands down. Beta 1 throws "Unknown activity BlockedItemTarget value".
				try {
					sdk.callOriginal("ActivityResolveBlockedItemTarget", [[], { Name: "ERProbe" }, { Appearance: [] }]);
					return false;
				} catch (e) {
					if (!/BlockedItemTarget/.test(String(/** @type {any} */ (e)?.message))) return false;
				}
				const KNOWN = new Set(["all", "inner", "outer", "innerFuzzy", "outerFuzzy", "innerStrict", "outerStrict"]);
				hook("ActivityResolveBlockedItemTarget", 1000, (args, next) => {
					const [items, activity, C] = args;
					if (KNOWN.has(activity?.BlockedItemTarget) || !Array.isArray(items)) return next(args);
					// (R134: an item in a slot something else blocks isn't offered)
					return items.filter((item) => !w.InventoryGroupIsBlocked?.(C, item?.Asset?.Group?.Name));
				});
				return "add-on activities without BlockedItemTarget work as on R134";
			},
		);

		treat(
			{
				id: "wce-expression",
				ext: "WCE",
				title: "WCE's animation engine was not told about a removed expression (R135)",
				why: "WCE edits ValidationSanitizeProperties so its animation engine lets go of an expression the game removes as invalid, or it could keep putting it back. R135 moved that check into its property rules, so WCE's edit no longer applies. ER tells the engine instead.",
				patients: ["WCE (animation engine)"],
			},
			() => {
				const check = w.ValidationSanitizeProperties;
				// The version and the code both have to match. Another add-on's wrapper hides the code; then the version decides.
				if (release() < 135 || typeof check !== "function" || String(check).includes("delete property.Expression;")) return false;
				hook("ValidationSanitizeProperties", 1000, (args, next) => {
					const [C, item] = args;
					const before = item?.Property?.Expression;
					const res = next(args);
					try {
						const group = item?.Asset?.Group?.Name;
						if (before && group && item.Property?.Expression == null && C?.IsPlayer?.() && w.bceAnimationEngineEnabled?.()) {
							w.CharacterSetFacialExpression(C, group, null);
						}
					} catch (e) {
						console.warn("[ER] wce-expression:", e);
					}
					return res;
				});
				return "WCE's animation engine lets go of removed expressions on R135";
			},
		);

		treat(
			{
				id: "stacking-init",
				selfCheck: true,
				ext: "game",
				title: "Item difficulty and height grew every time an item was loaded",
				why: "R134 adds Difficulty and HeightModifier together when it merges properties, and re-initialising an item merges its option's value into the value already there: a rope went 1, 2, 3... and Futuristic Heels lifted the character 6, 12, 18, 24 with every reload or echo. Outfits drifted out of place, restraints got harder, and BCX curses kept 'undoing changes' on the moving value. ER sets both back to what the item's chosen options give, which also repairs outfits saved with the inflated values.",
				patients: ["everyone", "BCX (curse spam)"],
			},
			() => {
				const gather = () => game(() => ExtendedItemGatherOptions);
				if (release() < 134 || typeof w.ExtendedItemInit !== "function" || typeof gather() !== "function") return false;
				// The game leaves the item's own sums out of the merge itself (BC hotfix of 20 Nov 2026): nothing to do.
				const typedInit = String(game(() => TypedItemInit) ?? "");
				if (/CommonOmit\(\s*Item\.Property\b/.test(typedInit) && /\[\s*"Difficulty"\s*,\s*"HeightModifier"\s*\]/.test(typedInit)) return false;
				const KEYS = ["Difficulty", "HeightModifier"];
				/** What the chosen options add up to, per key; a key no option or baseline sets is left out. @param {any} item */
				const expected = (item) => {
					/** @type {any[]} */
					let options = [];
					try {
						options = gather()(item) || [];
					} catch (e) {
						return null;
					}
					if (!options.length) return null;
					/** @type {Record<string, number>} */
					const sums = {};
					const baselines = new Set();
					for (const o of options) {
						for (const k of KEYS) {
							const v = o && o.Property && o.Property[k];
							if (typeof v === "number") sums[k] = (sums[k] ?? 0) + v;
						}
						const base = o && o.ParentData && o.ParentData.baselineProperty;
						if (base && !baselines.has(base)) {
							baselines.add(base);
							for (const k of KEYS) if (typeof base[k] === "number") sums[k] = (sums[k] ?? 0) + base[k];
						}
					}
					return sums;
				};
				hook("ExtendedItemInit", 1000, (args, next) => {
					const item = args[1];
					const res = next(args);
					try {
						const archetype = item && item.Asset && item.Asset.Archetype;
						if (!item || !item.Property || (archetype !== "typed" && archetype !== "modular")) return res;
						const want = expected(item);
						if (!want) return res;
						for (const k of KEYS) {
							if (typeof want[k] === "number") {
								// Exactly what the options give, 0 included: the game checks an item against its options with
								// ===, so a missing 0 would count as a change on every init and resend the outfit forever.
								if (item.Property[k] !== want[k]) item.Property[k] = want[k];
							} else if (item.Property[k] === 0) {
								// A 0 no option sets (left by an option change): saved outfits leave it out, so leave it out here.
								delete item.Property[k];
							}
						}
					} catch (e) {
						// A value we could not correct must never break the game's item setup.
					}
					return res;
				});
				// Changing an option takes the old option's value off and leaves a 0 behind; a saved outfit leaves 0 out.
				if (typeof w.ExtendedItemSetProperty === "function") {
					hook("ExtendedItemSetProperty", 999, (args, next) => {
						const res = next(args);
						const item = args[1];
						if (!item || !item.Property) return res;
						try {
							const want = expected(item) || {};
							for (const k of KEYS) if (item.Property[k] === 0 && typeof want[k] !== "number") delete item.Property[k];
						} catch (e) {
							// Leave the item as the game made it.
						}
						return res;
					});
				}
				return "an item's difficulty and height are what its options give, however often it loads";
			},
		);

		treat(
			{
				id: "option-rules",
				selfCheck: true,
				ext: "Echo",
				title: "Some add-on items counted as changed every time they loaded (lag, resends)",
				why: "R134 checks an item's settings against its rules on every load and strips names it does not know; the item's option then puts them straight back, so the item counts as changed every time and is sent to the room again. Echo's batons (R18Baton, 警棍) allow an activity the game does not have (PenetrateItem), so wearing one kept resending the outfit. The same goes for a single value: Echo's Large Anal Beads (大号拉珠) have 9 settings, the game knows bead counts up to 5. ER accepts the names and values an add-on item's own options declare.",
				patients: ["Echo", "any add-on item whose options name activities, effects... the game does not have"],
			},
			() => {
				if (release() < 134 || typeof w.ExtendedItemInit !== "function" || typeof w.ItemPropertiesValidate !== "function") return false;
				const gather = () => game(() => ExtendedItemGatherOptions);
				if (typeof gather() !== "function") return false;
				/** Option and baseline property objects already looked at. */
				const seen = new WeakSet();
				/** Makes the names one option of an item sets legal. @param {any} C @param {any} asset @param {any} props */
				const accept = (C, asset, props) => {
					if (!props || typeof props !== "object" || seen.has(props)) return;
					seen.add(props);
					const check = w.ItemPropertiesValidate(JSON.parse(JSON.stringify(props)), asset, { C, ignoreErrors: ["TypeRecord"] });
					if (!check || check.status === "ok") return;
					for (const key of Object.keys(check.errorDescriptions || {})) {
						const rules = game(() => PropertyData?.[key]);
						const known = rules && rules.metaData && rules.metaData.valueSet;
						// Lists of names (activities, effects...) and single values (a bead count): the item declares them, so they are legal on it.
						if (!(known instanceof Set)) continue;
						const values = Array.isArray(props[key]) ? props[key].filter((/** @type {any} */ v) => typeof v === "string") : [props[key]].filter((v) => typeof v === "string" || typeof v === "number");
						for (const v of values) known.add(v);
					}
				};
				hook("ExtendedItemInit", 1001, (args, next) => {
					const [C, item] = args;
					try {
						// Every extended item, the game's own too: its options always pass (checked once each), and some add-ons
						// list their items among the game's own.
						if (item && item.Asset && item.Asset.Extended) {
							for (const o of gather()(item) || []) {
								accept(C, item.Asset, o && o.Property);
								accept(C, item.Asset, o && o.ParentData && o.ParentData.baselineProperty);
							}
						}
					} catch (e) {
						// Leave the item to the game.
					}
					return next(args);
				});
				return "names an add-on item's options declare are legal on it, so it no longer counts as changed on every load";
			},
		);

		treat(
			{
				id: "default-color-compare",
				selfCheck: true,
				ext: "game",
				title: "Items whose options set colours kept resending (kicked for rate limit)",
				why: "R134's DefaultColor property has no comparison of its own, so the game compares a colour list with ===, which is never true for two lists even when every colour matches. An item whose options give each layer a default colour (all of Oculus Nihili's weapons) counted as changed on every load: the game resent the outfit, the server echoed it back as 'invalid', and so on until the server cut the player off with ErrorRateLimited. Kneeling and removing items were lost in the flood. ER compares the lists colour by colour.",
				patients: ["Oculus Nihili (weapons)", "any add-on item whose options set DefaultColor"],
			},
			() => {
				const entry = game(() => PropertyData?.DefaultColor);
				if (!entry || typeof entry.isSubset !== "function") return false;
				// The game compares lists properly itself (a later release): nothing to do.
				if (entry.isSubset(["#123456", "Default"], ["#123456", "Default"], {}) === true) return false;
				const fix = currentFix;
				/** The same colour, or the same colours in the same order. @param {unknown} a @param {unknown} b */
				const same = (a, b) => a === b || (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]));
				const original = { compare: entry._compare, isSubset: entry._isSubset };
				entry._compare = function (/** @type {unknown} */ a, /** @type {unknown} */ b, /** @type {any} */ data) {
					return fix && active(fix) ? same(a, b) : original.compare ? original.compare.call(this, a, b, data) : a === b;
				};
				entry._isSubset = function (/** @type {unknown} */ a, /** @type {unknown} */ b, /** @type {any} */ data) {
					return fix && active(fix) ? same(a, b) : original.isSubset ? original.isSubset.call(this, a, b, data) : a === b;
				};
				return "colour lists are compared colour by colour";
			},
		);

		treat(
			{
				id: "portal-code",
				selfCheck: true,
				ext: "game",
				title: "Holding a Portal Tablet with no link code kept resending (kicked for rate limit)",
				why: "R134's Portal Tablet starts with an empty link code, but the game's own check only accepts an 8-character code. A tablet nobody set a code on fails that check on every load: the game logs 'Sanitizing invalid ... PortalTablet', puts the same empty code back, resends the outfit, the server echoes it as 'invalid', and so on until ErrorRateLimited. ER lets the empty code (no link set) through; any other code is still checked by the game.",
				patients: ["anyone holding a Portal Tablet with no link code"],
			},
			() => {
				const entry = game(() => PropertyData?.PortalLinkCode);
				if (!entry || typeof entry.validate !== "function") return false;
				// The game accepts an empty code itself (a later release): nothing to do.
				if (entry.validate("", undefined, "").status === "ok") return false;
				const fix = currentFix;
				const original = entry._validate;
				entry._validate = function (/** @type {unknown} */ prop, /** @type {any} */ itemData, /** @type {any} */ defaults) {
					if (prop === "" && fix && active(fix)) return { status: "ok", value: "" };
					return original.call(this, prop, itemData, defaults);
				};
				return "an empty link code (no link set) passes the game's check";
			},
		);

		treat(
			{
				id: "wce-arousal",
				ext: "WCE",
				title: "WCE's Alternate arousal kept rising",
				why: "WCE's Alternate arousal edits the game's arousal timer by its old text. R134 rewrote that code (ActivityProgressCharacter, ActivityDecayCharacter), so WCE's edits no longer apply: its vibrator rules are gone, the ±20 limit on activities is ±25, and the 'enjoyment' multiplier an activity raises is never set back to 1. Every later arousal step stayed multiplied (up to 6x), so arousal kept climbing on its own. ER puts WCE's rules on R134's new functions, for characters using Alternate arousal only.",
				patients: ["WCE (Alternate arousal)"],
			},
			() => {
				if (release() < 134 || typeof w.ActivityProgressCharacter !== "function" || typeof w.ActivityDecayCharacter !== "function" || typeof w.ActivitySetArousalTimer !== "function") return false;
				/** A character WCE runs Alternate arousal for. @param {any} C */
				const alternate = (C) => !!C && !!C.BCEArousal && !!C.ArousalSettings;
				// Vibrators, as WCE's TimerProcess edit had it: every vibrator counts, low and medium speeds stop at a cap.
				hook("ActivityProgressCharacter", 1000, (args, next) => {
					const C = args[0];
					try {
						const s = C && C.ArousalSettings;
						if (!alternate(C) || s.OrgasmTimer > 0 || !w.PreferenceArousalAtLeast(C, "Hybrid") || s.ProgressTimer !== 0 || !C.IsEgged()) return next(args);
						let factor = -1;
						let maxIntensity = 0;
						let vibes = 0;
						let noOrgasmVibes = 0;
						for (const item of C.Appearance) {
							const zone = w.PreferenceGetZoneFactor(C, item.Asset.ArousalZone) - 2;
							const intensity = item.Property && item.Property.Intensity;
							if (!w.InventoryItemHasEffect(item, "Egged", true) || typeof intensity !== "number" || isNaN(intensity) || intensity < 0 || zone < 0) continue;
							vibes++;
							if (!w.PreferenceGetZoneOrgasm(C, item.Asset.ArousalZone)) noOrgasmVibes++;
							maxIntensity = Math.max(intensity, maxIntensity);
							factor += intensity + zone + 1;
						}
						if (factor >= 0) {
							const fetish = w.ActivityFetishFactor(C);
							if (fetish > 0) factor += Math.ceil(fetish / 3);
							if (fetish < 0) factor += Math.floor(fetish / 3);
						}
						let maxProgress = maxIntensity === 0 ? 40 + vibes * 5 : maxIntensity === 1 ? 70 + vibes * 5 : vibes === 0 || vibes > noOrgasmVibes ? 100 : 95;
						let step = 2;
						if (factor < 0) {
							w.ActivityVibratorLevel(C, 0);
							return;
						}
						if (factor < 1) {
							w.ActivityVibratorLevel(C, 1);
							maxProgress = Math.min(maxProgress, 35);
							step = 5;
						} else if (factor < 2) {
							w.ActivityVibratorLevel(C, 1);
							maxProgress = Math.min(maxProgress, 65);
							step = 4;
						} else if (factor < 3) {
							maxProgress = Math.min(maxProgress, 95);
							step = 3;
							w.ActivityVibratorLevel(C, 2);
						} else {
							w.ActivityVibratorLevel(C, Math.min(4, Math.floor(factor)));
						}
						if (maxProgress === 100) maxProgress = 105;
						const count = game(() => TimerLastArousalProgressCount) || 0;
						if (count % step === 0 && maxProgress - s.Progress > 0) {
							C.BCEEnjoyment = 1 + (factor > 1 ? Math.round(1.5 * Math.log2(factor)) : 0);
							w.ActivityTimerProgress(C, 1);
						}
						return;
					} catch (e) {
						return next(args);
					}
				});
				// The reset WCE put at the decay tick: without it, the multiplier an activity set stayed forever.
				hook("ActivityDecayCharacter", 1000, (args, next) => {
					const C = args[0];
					try {
						if (alternate(C) && w.PreferenceArousalAtLeast(C, "Hybrid")) C.BCEEnjoyment = 1;
					} catch (e) {
						// Leave it to the game.
					}
					return next(args);
				});
				// Activities: ±20 instead of the game's ±25. Inside WCE's own hook, which reads the Progress it was given.
				hook("ActivitySetArousalTimer", -10, (args, next) => {
					const [C, , , progress] = args;
					if (alternate(C) && typeof progress === "number") {
						const half = (Number(C.ArousalSettings.ProgressTimer) || 0) / 2;
						const combined = Math.round(half + progress);
						const limited = Math.max(-20, Math.min(20, combined));
						// The game rounds ProgressTimer / 2 + Progress: hand it what comes out at exactly the limit.
						if (limited !== combined) args[3] = limited - half;
					}
					return next(args);
				});
				return "WCE's Alternate arousal rules run on R134's arousal code";
			},
		);

		treat(
			{
				id: "image-addresses",
				selfCheck: true,
				ext: "Echo",
				title: "Some pictures failed to load (404 @nomap, 414 data:)",
				why: "Echo marks some body pictures '@nomap/' and removes the mark in the game's drawing functions; an add-on that loads pictures straight from the game's picture cache asks the server for '@nomap/Assets/...' and gets a 404. Another add-on hands over pictures as ' data:image...' with a space in front, which the browser treats as a file path (414). ER removes both before the picture is fetched.",
				patients: ["Echo (beta)", "any add-on that loads pictures by address"],
			},
			() => {
				if (typeof w.CommonFetch !== "function") return false;
				/** The address the picture really has, or null when it is fine. @param {string} url */
				const repair = (url) => {
					let out = url;
					const embedded = /^(?:.*?\/)?(?:\s|%20)+(data:image\/)/.exec(out.slice(0, 400));
					if (embedded) out = out.slice(embedded.index + embedded[0].length - embedded[1].length);
					if (out.startsWith("@nomap/")) out = out.slice(7);
					else if (out.indexOf("/@nomap/") !== -1 && !out.startsWith("data:")) out = out.replace("/@nomap/", "/");
					return out !== url ? out : null;
				};
				hook("CommonFetch", 1000, (args, next) => {
					try {
						const target = args[0];
						if (typeof target === "string") {
							const fixed = repair(target);
							if (fixed) args[0] = fixed;
						} else if (target instanceof URL) {
							const fixed = repair(target.href);
							if (fixed) args[0] = fixed;
						} else if (typeof Request !== "undefined" && target instanceof Request) {
							const fixed = repair(target.url);
							if (fixed) args[0] = new Request(fixed, target);
						}
					} catch (e) {
						// Fetch what was asked.
					}
					return next(args);
				});
				return "pictures with Echo's @nomap mark or a space before data: load";
			},
		);

		treat(
			{
				id: "echo-emoticon-icons",
				selfCheck: true,
				ext: "Echo",
				title: "Echo's own expression icons 404 (R135)",
				why: "Echo gives the Emoticon expression menu extra icons and points them at its own server by watching for buttons whose id starts with dialog-expression-button-grid-Emoticon. R135 builds those buttons without an id, so Echo never sees them and the game asks its own server for the icons (404). ER gives such buttons the id Echo looks for.",
				patients: ["Echo (Emoticon expression icons)"],
			},
			() => {
				const button = /** @type {any} */ (w).ElementButton;
				if (release() < 135 || !sdk || typeof button?.Create !== "function") return false;
				let emoticonIds = 0;
				// Before Echo's own hook (priority 0), so it sees the id.
				hook("ElementButton.Create", 100, (args, next) => {
					try {
						const image = args[2]?.image;
						if (args[0] == null && typeof image === "string" && image.startsWith("Icons/Expressions/Emoticon/")) {
							// Unique each time: the game builds the new buttons before removing the old ones, and a repeated id would hand back the old button.
							args[0] = `dialog-expression-button-grid-Emoticon-er${++emoticonIds}-` + image.slice(27).replace(/\W+/g, "-");
						}
					} catch (e) {
						// Build the button as asked.
					}
					return next(args);
				});
				return "Emoticon expression buttons carry the id Echo looks for";
			},
		);

		treat(
			{
				id: "item-property-nullish",
				selfCheck: true,
				ext: "game",
				title: "Add-ons that clear an item's Property crash (R135)",
				why: "On R134 an add-on could set an item's Property to nothing (or delete it) and the item simply had no extra settings. R135 guards every worn item and throws an error instead, so for example BCAR's ear wiggle and tail wag crash when no ear or tail settings were saved. ER turns 'nothing' into an empty Property, which is what R134 did in effect. Color, Difficulty and Asset keep the game's guard.",
				patients: ["BCAR (ear wiggle, tail wag)", "any add-on that clears item.Property"],
			},
			() => {
				const handler = /** @type {any} */ (w).AppearanceItem?._proxyHandler;
				if (release() < 135 || !handler || typeof handler.set !== "function") return false;
				const fix = currentFix;
				const set = handler.set;
				const remove = handler.deleteProperty;
				// The game reads these handler methods on every assignment, so items already worn are covered too.
				handler.set = function (/** @type {any} */ target, /** @type {any} */ name, /** @type {any} */ value, /** @type {any} */ receiver) {
					if (value == null && name === "Property" && active(fix)) value = {};
					return set.call(this, target, name, value, receiver);
				};
				if (typeof remove === "function") {
					handler.deleteProperty = function (/** @type {any} */ target, /** @type {any} */ name) {
						if (name === "Property" && active(fix)) return Reflect.set(target, name, {});
						return remove.call(this, target, name);
					};
				}
				return "an item's Property cleared by an add-on becomes empty instead of an error";
			},
		);

		treat(
			{
				id: "minigame-return",
				selfCheck: true,
				ext: "game",
				title: "Add-on minigames crashed when they ended",
				why: "R134 calls the minigame's return as a function; before, it could be the name of one (the game looked it up). Add-ons still pass names (LSCG's sleepy drink and brainwash games pass \"LSCG_InjectEnd_Sedative\"), so the game called a string when the minigame ended and the player was stuck. ER turns a name into its function.",
				patients: ["LSCG", "any add-on with its own minigame"],
			},
			() => {
				if (release() < 134 || typeof w.MiniGameEnd !== "function") return false;
				/** A function's name (like R133 took it, "Name" or "Name()", dotted paths too) as the function, or null. */
				const resolve = (/** @type {string} */ name) => {
					const path = name.trim().replace(/\(\)$/, "").split(".");
					/** @type {any} */
					let target = w;
					for (const key of path) target = target == null ? undefined : target[key];
					return typeof target === "function" ? () => target() : null;
				};
				const fixUp = () => {
					if (typeof w.MiniGameReturnFunction === "string") w.MiniGameReturnFunction = resolve(w.MiniGameReturnFunction);
				};
				if (typeof w.MiniGameStart === "function") {
					hook("MiniGameStart", 1000, (args, next) => {
						if (typeof args[2] === "string") args[2] = resolve(args[2]);
						return next(args);
					});
				}
				hook("MiniGameEnd", 1000, (args, next) => {
					fixUp();
					return next(args);
				});
				return "a minigame's return given by name works again";
			},
		);

		treat(
			{
				id: "missing-property",
				selfCheck: true,
				ext: "game",
				title: "Wiggling ears or wagging a tail with BCAR crashed the game",
				why: "R134's vibrator screen effect reads item.Property.Effect on every worn item, every frame, and expects every item to have a Property. BCAR's ear wiggle and tail wag put back the Property they saved, and when nothing was saved that is 'undefined', so players with the vibrator screen effect on (Solid or Animated) got 'item.Property is undefined' on every frame. ER gives an item with no Property an empty one before the game redraws it.",
				patients: ["BCAR (ear wiggle, tail wag)", "any add-on that clears an item's Property"],
			},
			() => {
				if (release() < 134) return false;
				/** @param {any} C */
				const fill = (C) => {
					if (!C || !Array.isArray(C.Appearance)) return;
					for (const item of C.Appearance) if (item && item.Property == null) item.Property = {};
				};
				const hooked = [
					hook("CharacterRefresh", 1000, (args, next) => {
						fill(args[0]);
						return next(args);
					}),
					hook("ChatRoomVibrationScreenFilter", 1000, (args, next) => {
						fill(args[3]);
						return next(args);
					}),
				];
				if (!hooked.some(Boolean)) return false;
				return "an item with no Property gets an empty one before it is drawn";
			},
		);

		treat(
			{
				id: "broken-items",
				selfCheck: true,
				ext: "game",
				title: "One broken item could stop the game",
				why: "The game loads and draws everyone's items in one go. If a single item can't be read (an add-on or script saved it wrong), the error stops the whole step: nobody's outfit updates, or the room stops drawing. ER skips only the item that fails, or the one character that can't be drawn, and leaves the rest alone. The error is still written to the console, once.",
				patients: ["any item an add-on or script saved wrong"],
			},
			() => {
				/** @type {Set<string>} */
				const warned = new Set();
				/** @param {string} what @param {unknown} e */
				const warn = (what, e) => {
					const key = `${what}: ${String((/** @type {any} */ (e))?.message ?? e)}`;
					if (warned.has(key) || warned.size >= 50) return;
					warned.add(key);
					console.warn(`[ER] ${what}, so ER skipped it:`, e);
				};
				/** Names come from other players: always short text. @param {unknown} v */
				const text = (v) => (typeof v === "string" ? v.slice(0, 60) : "?");
				const hooked = [
					// The game already drops an item it gets null for.
					hook("ServerBundledItemToAppearanceItem", 100000, (args, next) => {
						try {
							return next(args);
						} catch (e) {
							warn(`the item ${text(args[1]?.Group)}/${text(args[1]?.Name)} could not be read`, e);
							return null;
						}
					}),
					// Keeps what was worn before. Counted as valid on purpose: "invalid" makes the game send the outfit
					// again, and an item that fails every time would do that without end.
					hook("ValidationResolveAppearanceDiff", 100000, (args, next) => {
						try {
							return next(args);
						} catch (e) {
							warn(`the change to ${text(args[0])} could not be checked`, e);
							return { item: args[1] ?? null, valid: true };
						}
					}),
					hook("DrawCharacter", 100000, (args, next) => {
						try {
							return next(args);
						} catch (e) {
							warn(`the character ${text(args[0]?.Name)} (${Number(args[0]?.MemberNumber) || "?"}) could not be drawn`, e);
							// Whatever the half-finished drawing left switched on must not show on the rest of the screen.
							const drawn = args[4]?.destCanvas ?? args[5] ?? game(() => MainCanvas);
							if (drawn) {
								drawn.globalAlpha = 1;
								drawn.filter = "none";
								drawn.globalCompositeOperation = "source-over";
							}
							return undefined;
						}
					}),
				];
				if (!hooked.some(Boolean)) return false;
				return "an item or character that fails is skipped on its own";
			},
		);

		treat(
			{
				id: "activity-buttons",
				selfCheck: true,
				ext: "game",
				title: "The activity menu went empty and stayed empty",
				why: "R134 builds all of the activity menu's buttons in one go. If an add-on's picture or label code throws for a single activity, the menu shows nothing, and it stays empty every time it opens again. Echo's activity add-on (动作拓展) throws for its plushie activities when a 玩偶 plushie has no Property, and with SlimeCheat's God mode those activities show on everyone. ER gives the item an empty Property first; if a button still fails, ER draws that one button the game's own way, so the rest of the menu stays.",
				patients: ["Echo 动作拓展 (plushie activities)", "any add-on that hooks activity buttons"],
			},
			() => {
				if (release() < 134) return false;
				const name = "ElementButton.CreateForActivity";
				/** @param {any} C */
				const fill = (C) => {
					if (!C || !Array.isArray(C.Appearance)) return;
					for (const item of C.Appearance) if (item && item.Property == null) item.Property = {};
				};
				/** @type {Set<string>} */
				const warned = new Set();
				const hooked = hook(name, 100000, (args, next) => {
					fill(args[2]);
					fill(w.Player);
					try {
						return next(args);
					} catch (e) {
						const activity = String(args[1]?.Activity?.Name ?? "?");
						if (!warned.has(activity)) {
							warned.add(activity);
							console.warn(`ER: an add-on's button for the activity "${activity}" failed, so it is drawn without that add-on's changes:`, e);
						}
						return sdk.callOriginal(name, args);
					}
				});
				if (!hooked) return false;
				return "a broken activity button no longer empties the activity menu";
			},
		);

		treat(
			{
				id: "extension-pages",
				selfCheck: true,
				ext: "game",
				title: "Extensions past the third column were cut off",
				why: "R134's Preferences > Extensions grid shows 3 columns of 7 buttons. A 22nd extension starts a 4th column the screen has no room for, so the 4th column was cut in half and any further ones could not be reached. ER splits the buttons into pages of 21 and adds page buttons next to Exit. It only does this when there are more buttons than fit.",
				patients: ["every add-on with a settings page"],
			},
			() => {
				if (release() < 134 || typeof w.PreferenceSubscreenExtensionsLoad !== "function") return false;
				const GRID = "preference-extensions-grid";
				const MENU = "preference-subscreen-menu";
				const IDS = ["er-ext-prev", "er-ext-page", "er-ext-next"];
				let page = 0;
				/** @param {HTMLElement} b @param {boolean} hide */
				const hide = (b, hide) => {
					b.toggleAttribute("hidden", hide);
					b.style.display = hide ? "none" : "";
				};
				/**
				 * How many buttons the grid shows at once: its rows times its columns (3 x 7 on R134). Read with every button
				 * hidden, since a 22nd button adds a column the browser would count too.
				 * @param {HTMLElement} grid @param {HTMLElement[]} buttons
				 */
				const perPage = (grid, buttons) => {
					buttons.forEach((b) => hide(b, true));
					const cs = getComputedStyle(grid);
					const tracks = (/** @type {string} */ s) => (s && s !== "none" ? s.trim().split(/\s+/).length : 0);
					const n = tracks(cs.gridTemplateRows) * tracks(cs.gridTemplateColumns);
					return n > 0 ? n : 21;
				};
				const paginate = () => {
					for (const id of IDS) document.getElementById(id)?.remove();
					const grid = document.getElementById(GRID);
					const menu = document.getElementById(MENU);
					if (!grid || !menu) return;
					const buttons = /** @type {HTMLElement[]} */ (Array.from(grid.children));
					const size = perPage(grid, buttons);
					// Only a grid that runs sideways past its columns needs pages; one that already fits (or scrolls down) is left alone.
					if (buttons.length <= size || getComputedStyle(grid).gridAutoFlow.indexOf("column") < 0) {
						buttons.forEach((b) => hide(b, false));
						return;
					}
					const pages = Math.ceil(buttons.length / size);
					const label = document.createElement("span");
					const show = (/** @type {number} */ p) => {
						page = ((p % pages) + pages) % pages;
						buttons.forEach((b, i) => hide(b, Math.floor(i / size) !== page));
						label.textContent = `${page + 1}/${pages}`;
						grid.scrollLeft = 0;
					};
					/** @param {string} id @param {string} image @param {string} tip @param {number} step */
					const arrow = (id, image, tip, step) =>
						w.ElementButton.Create(id, () => show(page + step), { image, tooltip: tip, tooltipPosition: "bottom" });
					const prev = arrow(IDS[0], "Icons/Prev.png", "Previous page", -1);
					const next = arrow(IDS[2], "Icons/Next.png", "Next page", 1);
					label.id = IDS[1];
					label.style.cssText = "align-self: center; padding: 0 0.5em; color: black; white-space: nowrap; font-size: 1.2em;";
					// The menu runs right to left from Exit: this reads "< 1/2 >" then Exit.
					menu.append(next, label, prev);
					show(page);
				};
				const hooked = hook("PreferenceSubscreenExtensionsLoad", 1000, (args, next) => {
					const res = next(args);
					try {
						paginate();
					} catch (e) {
						console.warn("ER: could not split the extensions into pages:", e);
					}
					return res;
				});
				if (!hooked) return false;
				// A new visit to Preferences starts on the first page; coming back from an add-on's settings keeps the page.
				hook("PreferenceSubscreenMainLoad", 1000, (args, next) => {
					page = 0;
					return next(args);
				});
				return "the extensions list is split into pages when it is too long for the screen";
			},
		);

		treat(
			{
				id: "late-masks",
				selfCheck: true,
				ext: "Echo",
				title: "Cut-outs made by add-on masks did not show",
				why: "R134 draws an item before its mask picture has loaded and redraws the character once the picture arrives, but it finds the character from the picture's Assets/ path. Masks an add-on builds itself (Echo's 油光全身袜 detached sleeves and cut-outs) are blob: pictures with no such path, so nobody was redrawn and the cut never appeared.",
				patients: ["Echo", "any add-on that draws masks it generates itself"],
			},
			() => {
				if (release() < 134 || typeof w.GLDrawLoadTextureAlphaMask !== "function" || typeof w.DrawGetImage !== "function") return false;
				// Not by wrapping ImageCache's own method: something in the page rebuilds those methods from their
				// source, which loses a wrapper's variables and broke every picture load. Hooks on the two global
				// mask functions instead: a mask not loaded yet when it is drawn is watched, and once it arrives,
				// every character drawn with masks is asked to redraw once.
				/** @type {Set<string>} */
				const watching = new Set();
				const redraw = () => {
					for (const C of game(() => Character) || []) if (C && Array.isArray(C.AppearanceMasks) && C.AppearanceMasks.length) C.MustDraw = true;
				};
				const watch = (/** @type {unknown} */ url) => {
					if (typeof url !== "string" || watching.has(url)) return;
					const ready = () => {
						try {
							return !!w.DrawGetImage(url);
						} catch (e) {
							return false;
						}
					};
					if (ready()) return;
					watching.add(url);
					let tries = 0;
					const timer = setInterval(() => {
						// A picture still missing after a minute has failed; the game logs that itself.
						if (ready() || ++tries > 300) {
							clearInterval(timer);
							watching.delete(url);
							if (tries <= 300) redraw();
						}
					}, 200);
				};
				const watchAll = (/** @type {unknown} */ masks) => {
					if (Array.isArray(masks)) for (const m of masks) watch(m && m.Url);
				};
				// After add-ons that redirect mask pictures (Echo maps them at priority 0), so the address is the real one.
				hook("GLDrawLoadTextureAlphaMask", -1000, (args, next) => {
					const res = next(args);
					watchAll(args[5]);
					return res;
				});
				hook("DrawApplyTextureAlphaMask", -1000, (args, next) => {
					const res = next(args);
					watchAll(args[3]);
					return res;
				});
				return "characters are redrawn when a mask that was still loading arrives";
			},
		);

		treat(
			{
				id: "default-color",
				selfCheck: true,
				ext: "Echo",
				title: "Add-on items lost their default colours",
				why: "R134 reads default colours only from each layer's Color; the item-level DefaultColor add-ons use is ignored, so their items come out uncoloured and some (e.g. Echo's 淫纹) crash while drawing.",
				patients: ["Echo", "any add-on with its own items"],
			},
			() => {
				if (typeof w.AssetAssignDefaultColor !== "function" || typeof w.AssetMapLayer !== "function") return false;
				// Add-ons often call the original AssetAdd (skipping hooks), but AssetAdd itself still calls these two
				// by name: AssetMapLayer sees the item definition, AssetAssignDefaultColor sets the colours.
				/** @type {WeakMap<object, any>} */
				const defs = new WeakMap();
				hook("AssetMapLayer", 1000, (args, next) => {
					if (args[1] && args[3]) defs.set(args[1], args[3]);
					return next(args);
				});
				hook("AssetAssignDefaultColor", 1000, (args, next) => {
					const res = next(args);
					const asset = args[0];
					const def = asset && defs.get(asset);
					if (!def || def.DefaultColor == null) return res;
					// Add-ons already written for R134 colour their layers themselves.
					if (Array.isArray(def.Layer) && def.Layer.some((/** @type {any} */ l) => Array.isArray(l.Color) && l.Color.length)) return res;
					const fill = asset.Group.ColorSchema[0];
					const old = Array(asset.ColorableLayerCount).fill(fill);
					if (typeof def.DefaultColor === "string") old.fill(def.DefaultColor);
					else if (Array.isArray(def.DefaultColor)) def.DefaultColor.slice(0, old.length).forEach((/** @type {string} */ c, /** @type {number} */ i) => (old[i] = c));
					asset.DefaultColor = old;
					for (const layer of asset.Layer) {
						if (layer.AllowColorize && typeof layer.ColorIndex === "number" && old[layer.ColorIndex] !== undefined) layer.Color = [old[layer.ColorIndex]];
					}
					return res;
				});
				return "add-on items get their own default colours back";
			},
		);

		treat(
			{
				id: "wce-profile",
				ext: "WCE",
				title: "WCE's rich profiles and profile notes broke",
				why: "R134 rebuilt the profile screen as page elements. WCE's rich profile (clickable links, embedded pictures) looks for the old DescriptionInput box and never appears; its notes window draws its Save/Close buttons on the canvas under R134's own Save/Leave, so 'closing the notes' left the profile instead. ER gives WCE the box it looks for, fits WCE's views into the new screen, and puts real buttons in the menu bar for WCE's canvas ones.",
				patients: ["WCE"],
			},
			() => {
				const op = () => game(() => OnlineProfile);
				if (release() < 134 || !op()?.IDs || typeof w.OnlineProfileLoad !== "function" || typeof w.OnlineProfileClick !== "function") return false;
				const fix = currentFix;
				const wce = () => (w.bcModSdk?.getModsInfo?.() ?? []).some((/** @type {any} */ m) => m.name === "WCE");
				const ids = op().IDs;
				// WCE's canvas buttons (its own coordinates): edit toggle, refresh after a mode change, notes, note save/close.
				const AT = { toggle: [135, 105], refresh: [1665, 105], notes: [1565, 105], noteSave: [1765, 105], noteClose: [1865, 105] };
				const press = (/** @type {number[]} */ [x, y]) => {
					const ox = w.MouseX, oy = w.MouseY;
					w.MouseX = x;
					w.MouseY = y;
					try {
						w.OnlineProfileClick(new MouseEvent("click"));
					} finally {
						w.MouseX = ox;
						w.MouseY = oy;
					}
				};
				const style = document.createElement("style");
				style.id = "er-wce-profile";
				style.textContent = [
					`#${ids.screen} #bceRichOnlineProfile, #${ids.screen} #bceNoteInput { position: static !important; left: auto !important; top: auto !important; width: 100% !important; height: 100% !important; min-height: 20em; box-sizing: border-box; font-size: inherit !important; }`,
					`#${ids.screen}:has(#bceRichOnlineProfile) #${ids.description}, #${ids.screen}:has(#bceRichOnlineProfile) #${ids.ownersNotes} { display: none !important; }`,
					`#${ids.screen}.er-wce-notes #${ids.description}, #${ids.screen}.er-wce-notes #${ids.ownersNotes}, #${ids.screen}.er-wce-notes #bceRichOnlineProfile { display: none !important; }`,
					`#${ids.screen}.er-wce-notes #${ids.saveButton}, #${ids.screen}.er-wce-notes #${ids.cancelButton}, #${ids.screen}.er-wce-notes #${ids.ownersNotesButton}, #${ids.screen}.er-wce-notes #er-wce-toggle, #${ids.screen}.er-wce-notes #er-wce-notes { display: none !important; }`,
					`#${ids.screen}:not(.er-wce-notes) #er-wce-note-save, #${ids.screen}:not(.er-wce-notes) #er-wce-note-close { display: none !important; }`,
					"#DescriptionInput.er-wce-stand-in { display: none !important; }",
				].join("\n");
				(document.head || document.documentElement).append(style);
				const button = (/** @type {string} */ id, /** @type {string} */ image, /** @type {string} */ tooltip, /** @type {() => void} */ onClick) => {
					const EB = game(() => ElementButton);
					if (EB && typeof EB.Create === "function") return EB.Create(id, onClick, { image, tooltip });
					return Object.assign(document.createElement("button"), { id, title: tooltip, onclick: onClick, textContent: tooltip });
				};
				let richSeen = false;
				// Below WCE's own hook (it looks for the box right after the game's load returns).
				hook("OnlineProfileLoad", -100, (args, next) => {
					const res = next(args);
					if (!wce()) return res;
					try {
						setUp();
					} catch (e) {
						// ER's additions must never stop the profile from opening.
						console.warn("[ER] wce-profile:", e);
					}
					return res;
				});
				function setUp() {
					const screen = document.getElementById(ids.screen);
					if (!screen) return;
					richSeen = false;
					watch();
					if (!document.getElementById("DescriptionInput")) {
						const standIn = document.createElement("textarea");
						standIn.id = "DescriptionInput";
						standIn.className = "er-wce-stand-in";
						standIn.setAttribute("aria-hidden", "true");
						standIn.tabIndex = -1;
						screen.append(standIn);
					}
					const bar = document.getElementById(ids.cancelButton)?.parentElement;
					if (bar) {
						bar.append(
							Object.assign(button("er-wce-toggle", "Icons/Crafting.png", "[WCE] Formatted / plain text", () => press(AT.toggle)), { hidden: true }),
							...(document.getElementById("bceNoteInput") ? [button("er-wce-notes", "Icons/Notifications.png", "[WCE] Notes", () => press(AT.notes))] : []),
							button("er-wce-note-close", "Icons/Cancel.png", "[WCE] Close note", () => press(AT.noteClose)),
							button("er-wce-note-save", "Icons/Accept.png", "[WCE] Save note", () => press(AT.noteSave)),
						);
					}
				}
				/** Puts WCE's views inside the new screen and shows the right buttons. */
				const sync = () => {
					if (!active(fix)) return;
					const screen = document.getElementById(ids.screen);
					const area = document.getElementById(ids.description)?.parentElement;
					if (!screen || !area) return;
					const rich = document.getElementById("bceRichOnlineProfile");
					if (rich) richSeen = true;
					if (rich && rich.parentElement !== area) area.append(rich);
					const note = document.getElementById("bceNoteInput");
					const notesOpen = !!note && !note.classList.contains("bce-hidden");
					screen.classList.toggle("er-wce-notes", notesOpen);
					if (notesOpen && note.parentElement !== area) area.append(note);
					const toggle = document.getElementById("er-wce-toggle");
					if (toggle) toggle.hidden = !richSeen;
				};
				// WCE adds and shows its views on its own schedule: follow the page while the profile is open, and
				// every frame too.
				/** @type {MutationObserver | null} */
				let watcher = null;
				const watch = () => {
					watcher?.disconnect();
					watcher = new MutationObserver(() => {
						if (!document.getElementById(ids.screen)) {
							watcher?.disconnect();
							watcher = null;
							return;
						}
						try {
							sync();
						} catch (e) {
							/* never break the page */
						}
					});
					watcher.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
				};
				hook("OnlineProfileRun", -100, (args, next) => {
					const res = next(args);
					try {
						sync();
					} catch (e) {
						/* never break the page */
					}
					return res;
				});
				// The owner's notes button switches the text: let WCE refresh its formatted copy.
				if (typeof w.OnlineProfileSetMode === "function") {
					hook("OnlineProfileSetMode", -100, (args, next) => {
						const res = next(args);
						if (wce() && document.getElementById("bceRichOnlineProfile")) press(AT.refresh);
						return res;
					});
				}
				// WCE's notes box goes back to the page body when the profile closes, where WCE keeps it.
				hook("OnlineProfileUnload", -100, (args, next) => {
					const note = document.getElementById("bceNoteInput");
					if (note && note.parentElement !== document.body) document.body.append(note);
					watcher?.disconnect();
					watcher = null;
					document.getElementById("DescriptionInput")?.classList.contains("er-wce-stand-in") && document.getElementById("DescriptionInput")?.remove();
					return next(args);
				});
				return "WCE's formatted profiles and notes work in the new profile screen";
			},
		);

		treat(
			{
				id: "view-rebuild",
				selfCheck: true,
				ext: "LSCG",
				// LSCG 0.9.19 lets the game rebuild the view after the room screen reloads.
				fixedIn: "0.9.19",
				title: "Map buttons vanished",
				why: "R134 rebuilds the open room view's buttons when you come back to the room; LSCG skips the game when the view is already open (R133 did nothing there), so the map's arrows and editor stayed gone in map rooms.",
				patients: ["LSCG"],
			},
			() => {
				if (release() < 134 || typeof w.ChatRoomActivateView !== "function" || typeof w.ChatRoomIsViewActive !== "function") return false;
				// Above LSCG's hook (priority 1): rebuild the view afterwards if nobody let the game do it.
				hook("ChatRoomActivateView", 1000, (args, next) => {
					const view = game(() => ChatRoomViews)?.[args[0]];
					if (typeof view?.Activate !== "function" || !w.ChatRoomIsViewActive(args[0])) return next(args);
					const activate = view.Activate;
					let rebuilt = false;
					view.Activate = function (/** @type {any[]} */ ...a) {
						rebuilt = true;
						return activate.apply(this, a);
					};
					let res;
					try {
						res = next(args);
					} finally {
						view.Activate = activate;
					}
					if (!rebuilt) activate.call(view);
					return res;
				});
				return "the open view rebuilds its buttons again";
			},
		);

		treat(
			{
				id: "arousal-active",
				ext: "WCE",
				title: "PreferenceArousalIsActive() without a character",
				why: "R134 made it take a character; old calls with none crashed.",
				patients: ["WCE"],
			},
			() => {
				if (release() < 134) return false;
				return hook("PreferenceArousalIsActive", 1000, (args, next) => next(args[0] == null ? [w.Player, ...args.slice(1)] : args)) && "old calls use the player";
			},
		);

		treat(
			{
				id: "item-header",
				ext: "game",
				title: "ExtendedItemDrawHeader(X, Y, Item)",
				why: "R134 moved Item to the first argument and dropped the DialogFocusItem defaults.",
				patients: ["any"],
			},
			() => {
				if (release() < 134) return false;
				hook("ExtendedItemDrawHeader", 1000, (args, next) => (typeof args[0] === "number" || args.length === 0 ? next([args[2] ?? w.DialogFocusItem, args[0] ?? 1387, args[1] ?? 55]) : next(args)));
				hook("ExtendedItemFunctionPrefix", 1000, (args, next) => next(args.length ? args : [w.DialogFocusItem]));
				hook("ExtendedItemDrawButton", 1000, (args, next) => {
					if (args[4] === undefined) args[4] = w.DialogFocusItem;
					return next(args);
				});
				hook("ExtendedItemGetButtonColor", 1000, (args, next) => {
					if (args[6] === undefined) args[6] = w.DialogFocusItem;
					return next(args);
				});
				return "old argument order accepted";
			},
		);

		treat(
			{
				id: "debounce",
				ext: "game",
				title: "CommonDebounce(func) / CommonThrottle(func)",
				why: "R134 changed them to (interval, func) returning fn(...args); old callers passed only func and gave the interval on each call.",
				patients: ["any"],
			},
			() => {
				if (release() < 134) return false;
				for (const name of ["CommonDebounce", "CommonThrottle"]) {
					hook(name, 1000, (args, next) => {
						if (typeof args[0] !== "function") return next(args);
						const func = args[0];
						/** @type {Map<number, Function>} */
						const byWait = new Map();
						return function (/** @type {number} */ wait, /** @type {unknown[]} */ ...rest) {
							let fn = byWait.get(wait);
							if (!fn) byWait.set(wait, (fn = next([wait, func])));
							return fn.apply(this, rest);
						};
					});
				}
				return "old one-argument form accepted";
			},
		);
	}

	// ---- The panel: Preferences > Extensions > ER, or /er in a chat room ----

	/**
	 * ER's own call on a fix, shown next to its switch.
	 * @param {ChartEntry} c
	 * @returns {{ state: "running" | "paused" | "idle" | "off" | "failed", text: string }}
	 */
	function verdict(c) {
		if (c.status === "failed") return { state: "failed", text: `could not apply: ${c.detail ?? "error"}` };
		if (c.status === "off") return { state: "off", text: "switched off when the game loaded; reload after turning it back on" };
		if (c.status === "healthy") return { state: "idle", text: "not needed: this game version has what the add-ons use" };
		const f = forced(c);
		const paused = pausedReason(c.ext);
		if (f === "off") return { state: "off", text: "forced off" };
		const fixedBy = fixedByExtension(c);
		if (fixedBy && f !== "on") return { state: "idle", text: `not needed: ${EXTENSIONS[c.ext]?.label ?? c.ext} ${fixedBy} fixed this itself` };
		if (paused && c.selfCheck && f !== "on") return { state: "running", text: `checks for the problem itself each time, so it keeps running (${paused})` };
		if (paused && f !== "on") return { state: "paused", text: `paused by ER: ${paused}` };
		if (paused) return { state: "running", text: `forced on (${paused})` };
		return { state: "running", text: `should run: ${c.detail ?? "needed on this game version"}` };
	}

	const PANEL_ID = "er-panel";

	const CSS = `
#er-panel { position: fixed; top: 4vh; left: 50%; transform: translateX(-50%); width: min(760px, 94vw); max-height: 92vh; z-index: 100000;
	display: flex; flex-direction: column; background: #fff; color: #1d1a1a; border-radius: 14px; overflow: hidden;
	box-shadow: 0 12px 48px rgba(0,0,0,.45); font: 15px/1.45 system-ui, "Segoe UI", sans-serif; text-align: left; }
#er-panel * { box-sizing: border-box; }
#er-panel .er-head { display: flex; align-items: center; gap: 12px; padding: 12px 16px; background: #d81e1e; color: #fff; }
#er-panel .er-cross { width: 34px; height: 34px; flex: none; position: relative; background: #fff; border-radius: 8px; }
#er-panel .er-cross::before, #er-panel .er-cross::after { content: ""; position: absolute; background: #d81e1e; border-radius: 2px; }
#er-panel .er-cross::before { left: 13px; top: 6px; width: 8px; height: 22px; }
#er-panel .er-cross::after { left: 6px; top: 13px; width: 22px; height: 8px; }
#er-panel .er-logo { width: 40px; height: 40px; flex: none; border-radius: 9px; background: #fff; }
#er-panel .er-title { font-weight: 700; font-size: 17px; }
#er-panel .er-sub { opacity: .9; font-size: 13px; }
#er-panel .er-close { margin-left: auto; background: rgba(255,255,255,.18); color: #fff; border: 0; border-radius: 8px; width: 34px; height: 34px; font-size: 18px; cursor: pointer; }
#er-panel .er-body { overflow: auto; padding: 10px 16px 4px; }
#er-panel .er-help { font-size: 13px; color: #5d5555; margin: 2px 0 8px; }
#er-panel .er-option { display: flex; align-items: center; gap: 6px; font-size: 14px; margin: 0 0 8px; cursor: pointer; }
#er-panel .er-ext { border: 1px solid #ead9d9; border-radius: 10px; margin: 10px 0; overflow: hidden; }
#er-panel .er-ext-head { display: flex; align-items: center; gap: 10px; padding: 8px 10px; background: #fbf3f3; }
#er-panel .er-ext-name { font-weight: 700; }
#er-panel .er-ext-ver { font-size: 12px; color: #6b6464; }
#er-panel .er-fix { display: grid; grid-template-columns: 1fr auto; gap: 2px 10px; padding: 8px 10px; border-top: 1px solid #f3e6e6; }
#er-panel .er-fix-title { font-weight: 600; }
#er-panel .er-why { grid-column: 1 / -1; font-size: 12px; color: #6b6464; }
#er-panel .er-verdict { grid-column: 1 / -1; font-size: 13px; }
#er-panel .er-pill { display: inline-block; font-size: 11px; font-weight: 700; padding: 1px 7px; border-radius: 99px; margin-right: 6px; color: #fff; }
#er-panel .er-running { background: #1f9d55; }
#er-panel .er-paused { background: #b45309; }
#er-panel .er-idle { background: #6b6464; }
#er-panel .er-off { background: #3f3939; }
#er-panel .er-failed { background: #d81e1e; }
#er-panel .er-seg { display: inline-flex; border: 1px solid #d9c4c4; border-radius: 8px; overflow: hidden; margin-left: auto; flex: none; align-self: start; }
#er-panel .er-seg button { border: 0; background: #fff; color: #1d1a1a; padding: 4px 10px; font: inherit; font-size: 13px; cursor: pointer; }
#er-panel .er-seg button + button { border-left: 1px solid #d9c4c4; }
#er-panel .er-seg button[aria-pressed="true"] { background: #d81e1e; color: #fff; }
#er-panel .er-foot { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; padding: 10px 16px; border-top: 1px solid #ead9d9; font-size: 13px; color: #5d5555; }
#er-panel .er-foot button { margin-left: auto; background: #d81e1e; color: #fff; border: 0; border-radius: 8px; padding: 7px 14px; font: inherit; font-weight: 600; cursor: pointer; }
#er-panel a { color: #d81e1e; }
#er-panel .er-report { width: 100%; height: 50vh; font: 12px/1.4 ui-monospace, Consolas, monospace; white-space: pre; resize: vertical; margin-bottom: 8px; }
`;

	/**
	 * Builds an element with text only (never HTML), so names and messages cannot inject markup.
	 * @param {string} tag
	 * @param {string} [cls]
	 * @param {string} [text]
	 */
	function el(tag, cls, text) {
		const e = document.createElement(tag);
		if (cls) e.className = cls;
		if (text != null) e.textContent = text;
		return e;
	}

	/**
	 * The Auto / On / Off switch for one key.
	 * @param {string} key An extension id or a fix id.
	 * @param {string} label What the switch is for, for screen readers.
	 */
	function modeSwitch(key, label) {
		const seg = el("span", "er-seg");
		seg.setAttribute("role", "group");
		seg.setAttribute("aria-label", label);
		for (const m of /** @type {Mode[]} */ (["auto", "on", "off"])) {
			const b = /** @type {HTMLButtonElement} */ (el("button", undefined, m === "auto" ? "Auto" : m === "on" ? "On" : "Off"));
			b.type = "button";
			b.setAttribute("aria-pressed", String(modeOf(key) === m));
			b.addEventListener("click", () => {
				if (m === "auto") delete settings.mode[key];
				else settings.mode[key] = m;
				saveSettings();
				renderPanel();
			});
			seg.append(b);
		}
		return seg;
	}

	/** Draws (or redraws) the panel's contents. */
	function renderPanel() {
		const panel = document.getElementById(PANEL_ID);
		if (!panel || panel.dataset.report) return;
		const body = /** @type {HTMLElement} */ (panel.querySelector(".er-body"));
		const scroll = body.scrollTop;
		body.replaceChildren();
		const updates = el("label", "er-option");
		const box = /** @type {HTMLInputElement} */ (el("input"));
		box.type = "checkbox";
		box.checked = settings.notifyUpdates;
		box.addEventListener("change", () => {
			settings.notifyUpdates = box.checked;
			saveSettings();
		});
		updates.append(box, document.createTextNode(" Tell me when a new ER is ready (reload the game to get it)"));
		body.append(updates);
		const marks = el("label", "er-option");
		const markBox = /** @type {HTMLInputElement} */ (el("input"));
		markBox.type = "checkbox";
		markBox.checked = settings.badges;
		markBox.addEventListener("change", () => {
			settings.badges = markBox.checked;
			saveSettings();
		});
		marks.append(markBox, document.createTextNode(" Show the ER mark on ER users in rooms (their version under the mouse)"));
		body.append(marks);
		body.append(
			el(
				"p",
				"er-help",
				"Every switch starts on Auto: ER runs a fix only when the game needs it. Fixes that check for the problem themselves each time keep running when their extension updates (if the update fixed it, they find nothing to do); the others pause by themselves until ER is tested with the new version. Use On or Off to force a choice.",
			),
		);
		for (const [ext, info] of Object.entries(EXTENSIONS)) {
			const fixes = chart.filter((c) => c.ext === ext);
			if (!fixes.length) continue;
			const box = el("section", "er-ext");
			const head = el("div", "er-ext-head");
			const names = el("div");
			names.append(el("div", "er-ext-name", info.label));
			if (info.mods) {
				const v = installedVersion(ext);
				const paused = pausedReason(ext);
				names.append(
					el("div", "er-ext-ver", v ? `installed ${v} · tested ${[info.tested].flat().join(", ")}${paused ? " · ER pauses these fixes until it is tested again" : ""}` : `not loaded · tested ${[info.tested].flat().join(", ")}`),
				);
			}
			head.append(names, modeSwitch(ext, `${info.label}: all fixes`));
			box.append(head);
			for (const c of fixes) {
				const row = el("div", "er-fix");
				row.append(el("div", "er-fix-title", c.title), modeSwitch(c.id, c.title));
				const v = verdict(c);
				const verdictLine = el("div", "er-verdict");
				verdictLine.append(el("span", `er-pill er-${v.state}`, v.state === "idle" ? "not needed" : v.state), document.createTextNode(`ER: ${v.text}`));
				row.append(verdictLine, el("div", "er-why", `${c.why} Helps: ${c.patients.join(", ")}.`));
				box.append(row);
			}
			body.append(box);
		}
		body.scrollTop = scroll;
	}

	function closePanel() {
		document.getElementById(PANEL_ID)?.remove();
		document.getElementById(`${PANEL_ID}-style`)?.remove();
	}

	/**
	 * Opens the panel, or with `report`, the same window showing a report to copy.
	 * @param {() => void} [onClose]
	 * @param {string} [report]
	 */
	function openPanel(onClose, report) {
		closePanel();
		const style = el("style");
		style.id = `${PANEL_ID}-style`;
		style.textContent = CSS;
		document.head.append(style);
		const panel = el("div");
		panel.id = PANEL_ID;
		panel.setAttribute("role", "dialog");
		panel.setAttribute("aria-label", "ER - Extension Repairer");
		const head = el("div", "er-head");
		const titles = el("div");
		titles.append(el("div", "er-title", `ER - Extension Repairer ${VERSION}`), el("div", "er-sub", `Emergency room for add-ons · game ${game(() => GameVersion) ?? "?"}${testBuild() ? " (test build)" : ""}`));
		const close = /** @type {HTMLButtonElement} */ (el("button", "er-close", "✕"));
		close.type = "button";
		close.setAttribute("aria-label", "Close");
		close.addEventListener("click", () => {
			closePanel();
			onClose?.();
		});
		const logo = /** @type {HTMLImageElement} */ (el("img", "er-logo"));
		logo.src = LOGO;
		logo.alt = "";
		logo.addEventListener("error", () => logo.replaceWith(el("div", "er-cross")));
		head.append(logo, titles, close);
		const body = el("div", "er-body");
		const foot = el("div", "er-foot");
		const link = el("a", undefined, "Source and reports");
		link.setAttribute("href", REPO);
		link.setAttribute("target", "_blank");
		link.setAttribute("rel", "noopener");
		panel.append(head, body, foot);
		// Keys typed in the panel must not reach the game.
		panel.addEventListener("keydown", (e) => e.stopPropagation());
		if (report != null) {
			panel.dataset.report = "1";
			body.append(el("p", "er-help", "What ER saw while it watched. Nothing was sent anywhere: copy it and give it to whoever is helping you. It shows your worn items (names, colours, crafts) and nothing else."));
			const box = /** @type {HTMLTextAreaElement} */ (el("textarea", "er-report"));
			box.readOnly = true;
			box.value = report;
			body.append(box);
			const copy = /** @type {HTMLButtonElement} */ (el("button", undefined, "Copy"));
			copy.type = "button";
			copy.addEventListener("click", async () => {
				try {
					await navigator.clipboard.writeText(report);
				} catch {
					box.select();
					document.execCommand("copy");
				}
				copy.textContent = "Copied";
			});
			foot.append(el("span", undefined, "/er watch records again; /er opens the fixes."), copy);
			document.body.append(panel);
			return;
		}
		const reload = /** @type {HTMLButtonElement} */ (el("button", undefined, "Reload to apply"));
		reload.type = "button";
		reload.addEventListener("click", () => location.reload());
		foot.append(el("span", undefined, "Most switches act at once; fixes that start with the game need a reload."), link, reload);
		document.body.append(panel);
		renderPanel();
	}

	// ---- /er watch: what keeps changing, for players who cannot use the console ----

	/** Set while a recording runs. */
	let watching = false;

	/**
	 * Records the player's worn items for a while: every change per group, each reload of the player's appearance
	 * and each update the player sends, the room's messages about curses, and the game's warnings about invalid
	 * appearances. Then shows it as text to copy. A loop shows up as a group flipping between two states.
	 * @param {number} [seconds]
	 * @returns {Promise<string | null>} The report, or null when a recording was already running.
	 */
	async function watch(seconds = 20) {
		if (watching) return null;
		watching = true;
		const started = Date.now();
		const stamp = () => `${((Date.now() - started) / 1000).toFixed(2)}s`;
		const say = (/** @type {string} */ text) => {
			if (game(() => CurrentScreen) === "ChatRoom" && typeof w.ChatRoomSendLocal === "function") w.ChatRoomSendLocal(`✚ ${text}`);
		};
		/** One group's item as text. @param {any} item */
		const describe = (item) => {
			if (!item) return "(nothing)";
			const text = JSON.stringify({ Name: item.Asset?.Name, Color: item.Color, Difficulty: item.Difficulty, Property: item.Property, Craft: item.Craft });
			return text.length > 3000 ? `${text.slice(0, 3000)}... (${text.length} chars)` : text;
		};
		const states = () => {
			/** @type {Map<string, string>} */
			const out = new Map();
			for (const item of w.Player?.Appearance ?? []) if (item?.Asset) out.set(item.Asset.Group.Name, describe(item));
			return out;
		};
		const first = states();
		/** @type {Map<string, string[]>} */
		const changes = new Map();
		let last = first;
		const look = (/** @type {string} */ why) => {
			const now = states();
			for (const group of new Set([...last.keys(), ...now.keys()])) {
				const b = now.get(group) ?? "(nothing)";
				if ((last.get(group) ?? "(nothing)") === b) continue;
				if (!changes.has(group)) changes.set(group, []);
				changes.get(group)?.push(`${stamp()} ${why}: ${b}`);
			}
			last = now;
		};
		const events = { sent: 0, reloads: 0 };
		/** @type {string[]} */
		const lines = [];
		/** @type {(() => void)[]} */
		const undo = [];
		const isPlayer = (/** @type {any} */ C) => !!C && C === w.Player;
		if (sdk) {
			try {
				undo.push(
					sdk.hookFunction("ChatRoomCharacterUpdate", -10000, (/** @type {any[]} */ args, /** @type {(a: any[]) => any} */ next) => {
						if (isPlayer(args[0])) {
							events.sent++;
							look("before sending");
						}
						return next(args);
					}),
					sdk.hookFunction("ServerAppearanceLoadFromBundle", -10000, (/** @type {any[]} */ args, /** @type {(a: any[]) => any} */ next) => {
						const res = next(args);
						if (isPlayer(args[0])) {
							events.reloads++;
							look("after a reload");
						}
						return res;
					}),
					sdk.hookFunction("ChatRoomMessage", -10000, (/** @type {any[]} */ args, /** @type {(a: any[]) => any} */ next) => {
						try {
							const data = args[0];
							const text = typeof data?.Content === "string" ? data.Content : "";
							if (data && data.Type !== "Hidden" && /curse|protection|BCX/i.test(text)) lines.push(`${stamp()} chat ${data.Type} from ${data.Sender}: ${text.slice(0, 300)}`);
						} catch {
							// A message we cannot read is not worth breaking the chat for.
						}
						return next(args);
					}),
				);
			} catch (e) {
				lines.push(`(could not hook: ${String((e && e.message) || e)})`);
			}
		}
		const consoleWas = { warn: console.warn, error: console.error };
		for (const kind of /** @type {const} */ (["warn", "error"])) {
			console[kind] = function (/** @type {any[]} */ ...a) {
				try {
					const text = a
						.map((x) => {
							if (typeof x === "string") return x;
							try {
								return JSON.stringify(x);
							} catch {
								return String(x);
							}
						})
						.join(" ");
					if (/sanitiz|invalid appearance|BCX|curse|rate/i.test(text)) lines.push(`${stamp()} console.${kind}: ${text.slice(0, 400)}`);
				} catch {
					// Never let the recorder break a warning.
				}
				return consoleWas[kind].apply(this, a);
			};
		}
		say(`ER is watching your items for ${seconds} seconds. Carry on as normal; a window with the report opens when it is done.`);
		const poll = setInterval(() => look("seen"), 200);
		try {
			await new Promise((r) => setTimeout(r, seconds * 1000));
		} finally {
			clearInterval(poll);
			look("seen");
			for (const u of undo) {
				try {
					u();
				} catch {
					// Already gone.
				}
			}
			console.warn = consoleWas.warn;
			console.error = consoleWas.error;
			watching = false;
		}
		const mods = (w.bcModSdk?.getModsInfo?.() ?? []).map((/** @type {any} */ m) => `${m.name} ${m.version}`).join(", ");
		const bcxFix = chart.find((c) => c.id === "bcx-curse-loop");
		const out = [
			`ER ${VERSION} watch, ${seconds} s, game ${game(() => GameVersion) ?? "?"}, ${new Date().toISOString()}`,
			`Mods: ${mods || "none"}`,
			`Switches set by hand: ${Object.entries(settings.mode).map(([k, v]) => `${k}=${v}`).join(", ") || "none"}`,
			bcxFix ? `BCX curse fix: ${bcxFix.status}; ${verdict(bcxFix).text}` : "BCX curse fix: not on the chart",
			`Updates sent: ${events.sent}, appearance reloads: ${events.reloads}`,
			"",
			changes.size ? "Items that changed (first line is how it started):" : "No worn item changed while ER watched.",
		];
		for (const [group, list] of changes) {
			out.push(`== ${group} (${list.length} change${list.length === 1 ? "" : "s"})`, `start: ${first.get(group) ?? "(nothing)"}`, ...list.slice(0, 40));
			if (list.length > 40) out.push(`... ${list.length - 40} more`);
		}
		if (lines.length) out.push("", "Messages and warnings:", ...lines.slice(0, 60));
		const report = out.join("\n");
		openPanel(undefined, report);
		return report;
	}

	/** ER's logo, from the repo (the same files the install page uses). */
	const LOGO = "https://cdn.jsdelivr.net/gh/Proudkiller0015/extension-repairer@main/icon-128.png";

	/** A red cross, used if the logo cannot load. */
	const ICON = `data:image/svg+xml,${encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#d81e1e"/><rect x="26" y="12" width="12" height="40" rx="3" fill="#fff"/><rect x="12" y="26" width="40" height="12" rx="3" fill="#fff"/></svg>',
	)}`;

	/** Adds ER to Preferences > Extensions. @returns {boolean} Whether the game was ready for it. */
	function registerSettings() {
		const registry = game(() => PreferenceExtensionsSettings);
		if (typeof w.PreferenceRegisterExtensionSetting !== "function" || !registry || typeof registry !== "object") return false;
		if (registry.ER) return true;
		w.PreferenceRegisterExtensionSetting({
			Identifier: "ER",
			ButtonText: "ER - Extension Repairer",
			Image: LOGO,
			load: () => openPanel(() => game(() => PreferenceSubscreenExtensionsClear())),
			run: () => {},
			click: () => {},
			exit: () => {
				closePanel();
				return true;
			},
			unload: () => closePanel(),
		});
		return true;
	}

	function registerCommand() {
		if (typeof w.CommandCombine !== "function" || !Array.isArray(w.Commands) || w.Commands.some((/** @type {any} */ c) => c.Tag === "er")) return;
		w.CommandCombine([
			{
				Tag: "er",
				Description: ": ER - Extension Repairer: open the fixes panel (/er watch: record what keeps changing on you, to copy and send)",
				Action: (/** @type {string} */ args) => {
					if (/^\s*watch\b/i.test(String(args ?? ""))) watch();
					else openPanel();
				},
			},
		]);
	}

	// ---- Start ----

	/**
	 * The game's own scripts are all in index.html, so they have all run once the document is parsed. Starting
	 * earlier could put a stand-in in front of a name the game is still about to declare.
	 */
	const ready = () => document.readyState !== "loading" && typeof w.GameVersion === "string" && typeof w.CommonSetScreen === "function";

	/**
	 * Every 15 minutes, ask GitHub Pages for the newest version; when it is newer than this copy, say so once
	 * (a game toast, and a line in the chat if the player is in a room). ER always loads the newest copy on a
	 * reload, so a reload is all it takes. Switched off with the panel's first box.
	 */
	/** @type {() => Promise<void>} */
	let checkForUpdate = async () => {};
	function watchForUpdates() {
		/** @type {string | null} */
		let told = null;
		const check = async () => {
			if (!settings.notifyUpdates) return;
			try {
				const text = await (await fetch(`${NEWEST}?v=${Date.now()}`, { cache: "no-store" })).text();
				const latest = /const VERSION = "(\d+\.\d+\.\d+)"/.exec(text)?.[1];
				if (!latest || !newer(latest, VERSION) || latest === told) return;
				told = latest;
				const message = `ER ${latest} is ready (you have ${VERSION}). Reload the game to update.`;
				const toast = game(() => ToastManager);
				if (toast && typeof toast.info === "function") toast.info(message, { title: "ER update", duration: 20000 });
				if (game(() => CurrentScreen) === "ChatRoom" && typeof w.ChatRoomSendLocal === "function") w.ChatRoomSendLocal(`✚ ${message}`);
				if (!toast) console.info(`[ER] ${message}`);
			} catch {
				// Offline or GitHub down: try again next time.
			}
		};
		checkForUpdate = check;
		setInterval(check, 15 * 60 * 1000);
	}

	// ---- The ER mark: ER users in a room see each other's, with the version under the mouse (like SlimeBeep's slime) ----

	/** Content of the hidden room message ER copies greet each other with: Dictionary [{ er: version, reply? }]. */
	const ROOM_HELLO = "ER";
	/** The mark: ER's logo, small. */
	const BADGE = "https://cdn.jsdelivr.net/gh/Proudkiller0015/extension-repairer@main/icon-64.png";
	/** @type {Map<number, string>} Member number -> ER version, for people met in a chat room. */
	const roomVersions = new Map();
	/** @type {Map<number, number>} Member number -> when we last answered their hello. */
	const helloAnswered = new Map();
	/** The room ER last said hello in. */
	let helloRoom = "";

	/** Says hello to the room (hidden), or answers one person's hello; other ER copies answer with their version. @param {number} [to] */
	function sendHello(to) {
		try {
			w.ServerSend("ChatRoomChat", { Content: ROOM_HELLO, Type: "Hidden", ...(to ? { Target: to } : {}), Dictionary: [{ er: VERSION, ...(to ? {} : { reply: true }) }] });
		} catch (e) {
			/* no room, no hello */
		}
	}

	/** Draws the mark above an ER user, right of SlimeBeep's slime, and the version while the mouse is on it. @param {any} C @param {number} x @param {number} y @param {number} zoom */
	function drawBadge(C, x, y, zoom) {
		try {
			if (!settings.badges || !C || typeof C.MemberNumber !== "number" || !w.Player) return;
			const hidden = game(() => ChatRoomHideIconState);
			if (typeof hidden === "number" && hidden > 0) return;
			const version = C.MemberNumber === w.Player.MemberNumber ? VERSION : roomVersions.get(C.MemberNumber);
			if (!version) return;
			const [bx, by, size] = [x + 368 * zoom, y + 42 * zoom, 34 * zoom];
			const mouse = typeof w.MouseIn === "function";
			// SlimeBeep writes its version right of its slime (x+330), over this spot: step aside while it does.
			if (mouse && w.MouseIn(x + 330 * zoom, by, size, size)) return;
			w.DrawImageResize(BADGE, bx, by, size, size);
			if (mouse && w.MouseIn(bx, by, size, size)) w.DrawTextFit(version, x + 440 * zoom, by + 18 * zoom, 66 * zoom, "#ff6b6b", "black");
		} catch (e) {
			/* a mark is never worth an error */
		}
	}

	/** The hello listener, the drawing and the once-per-room hello. */
	function badges() {
		if (typeof w.ChatRoomMessage === "function") {
			hook("ChatRoomMessage", 1000, (args, next) => {
				try {
					const m = args[0];
					if (m && m.Type === "Hidden" && m.Content === ROOM_HELLO && typeof m.Sender === "number" && w.Player && m.Sender !== w.Player.MemberNumber) {
						const d = Array.isArray(m.Dictionary) ? m.Dictionary[0] : null;
						const v = d && typeof d === "object" ? d.er : null;
						if (typeof v === "string" && /^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v)) {
							roomVersions.set(m.Sender, v);
							if (d.reply === true && Date.now() - (helloAnswered.get(m.Sender) || 0) > 10000) {
								helloAnswered.set(m.Sender, Date.now());
								sendHello(m.Sender);
							}
						}
					}
				} catch (e) {
					/* not ours */
				}
				return next(args);
			});
		}
		if (typeof w.ChatRoomCharacterViewDrawOverlay === "function") {
			hook("ChatRoomCharacterViewDrawOverlay", 0, (args, next) => {
				const res = next(args);
				drawBadge(args[0], args[1], args[2], args[3]);
				return res;
			});
		}
		setInterval(() => {
			let room = "";
			try {
				const data = game(() => ChatRoomData);
				if (typeof w.ServerPlayerIsInChatRoom === "function" && w.ServerPlayerIsInChatRoom() && data && data.Name) room = String(data.Name);
			} catch (e) {
				room = "";
			}
			if (room === helloRoom) return;
			helloRoom = room;
			if (room) sendHello();
		}, 1000);
	}

	function start() {
		watchForUpdates();
		standInFixes();
		const sdkReady = () => {
			if (!w.bcModSdk) return false;
			sdk = w.bcModSdk.registerMod({ name: "ER", fullName: "ER - Extension Repairer", version: VERSION, repository: REPO });
			hookFixes();
			badges();
			return true;
		};
		const commandTimer = setInterval(() => {
			if (typeof w.CommandCombine === "function" && Array.isArray(w.Commands)) {
				registerCommand();
				clearInterval(commandTimer);
			}
		}, 500);
		if (!registerSettings()) {
			const t = setInterval(() => registerSettings() && clearInterval(t), 500);
		}
		if (!sdkReady()) {
			const t = setInterval(() => sdkReady() && clearInterval(t), 100);
		}
		const treated = () => chart.filter((c) => c.status === "treated").map((c) => c.id);
		console.info(`%c✚ ER ${VERSION}%c treating: ${treated().join(", ") || "nothing"} (settings: /er or Preferences > Extensions)`, "color:#e02424;font-weight:bold", "");
	}

	w.ER = {
		version: VERSION,
		repository: REPO,
		/** Looks for a newer ER now (it also does every 15 minutes) and says so if there is one. */
		checkForUpdate: () => checkForUpdate(),
		/** The chart: what each fix found. */
		chart: () => chart.map((c) => ({ ...c })),
		/** Names ER put back on window. */
		standIns: () => [...standIns],
		/** Opens the fixes panel. */
		open: () => openPanel(),
		/** Records what changes on the player's items for a while, then shows a report to copy (/er watch). */
		watch: (/** @type {number | undefined} */ seconds) => watch(seconds),
	};

	/**
	 * CDNs can keep handing out an old copy for hours. Before starting, ask GitHub Pages for its version; if it is
	 * newer, load that copy instead of this one. Gives up after 3 seconds so ER still starts offline.
	 * @returns {Promise<boolean>} Whether this copy should start.
	 */
	async function shouldStart() {
		if (w.ER?.handoverTo === VERSION) return true;
		try {
			const ctrl = new AbortController();
			const timer = setTimeout(() => ctrl.abort(), 3000);
			const text = await (await fetch(`${NEWEST}?v=${Date.now()}`, { cache: "no-store", signal: ctrl.signal })).text();
			clearTimeout(timer);
			const latest = /const VERSION = "(\d+\.\d+\.\d+)"/.exec(text)?.[1];
			if (latest && newer(latest, VERSION)) {
				w.ER.handoverTo = latest;
				const script = document.createElement("script");
				script.src = `${NEWEST}?v=${latest}`;
				script.crossOrigin = "anonymous";
				// If the newer copy cannot load after all, this one starts.
				script.addEventListener("error", () => go());
				(document.head || document.documentElement).append(script);
				console.info(`[ER] ${VERSION} is outdated; loading ${latest}`);
				return false;
			}
		} catch {
			// Offline or blocked: this copy is fine.
		}
		return true;
	}

	let started = false;
	function go() {
		if (started) return;
		started = true;
		if (ready()) start();
		else {
			const t = setInterval(() => {
				if (ready()) {
					clearInterval(t);
					start();
				}
			}, 50);
		}
	}

	shouldStart().then((ok) => ok && go());
})();
