'use strict';

import * as core from './core.js'
import * as addon_tabs from './addon.tabs.js'
import * as backup from './backup.js'

import Mutex from '/common/mutex.js'

// internal
let groupUuid = 0;
let groups    = []; // cache
let groupLock = new Mutex();

function newGroupId() {
	return groupUuid += 1;
}

export async function saveGroups() {
	const windows = await browser.windows.getAll({});

	await Promise.all(windows.map(async(window) => {
		let windowGroups = [];
		for (const group of groups) {
			if (group.windowId == window.id) {
				windowGroups.push(group);
			}
		}
		await browser.sessions.setWindowValue(window.id, 'groups', windowGroups);
	}));

	// Mirror group metadata (title, rect/sessionStorage, etc.) to persistent
	// storage so it survives window close/restore. Tab→group membership is
	// mirrored separately as pvUrlMap (see addon.tabs.js).
	await browser.storage.local.set({ pvGroups: groups });
}

function sanitizeGroup(group) {
	return {
		cookieStoreId: group.cookieStoreId,
		id:            group.id,
		title:         group.title,
		windowId:      group.windowId,

		lastAccessed:  group.lastAccessed, // temporary
	}
}
// ----

export async function setActiveId(windowId, groupId) {
	let unlock = await groupLock.lock();
	if (!groups.find(group => group.id == groupId)) {
		await unlock();
		return undefined;
	}
	await unlock();
	return browser.sessions.setWindowValue(windowId, 'activeGroup', groupId);
}

export async function getActiveId(windowId) {
	return browser.sessions.getWindowValue(windowId, 'activeGroup');
}




// Ensure that a group with the given ID exists for the given window.
// If already in memory, returns it. Otherwise tries to restore from
// persistent storage (pvGroups mirror). If still not found, creates a
// minimal group on the fly.
export async function ensureGroupExists(groupId, windowId) {
	if (groupId === undefined || groupId === null || groupId === -1) return null;

	let unlock = await groupLock.lock();
	let existing = groups.find(g => g.id === groupId && g.windowId === windowId);
	if (existing) {
		await unlock();
		return existing;
	}
	await unlock();

	// Try persistent storage
	const stored = await browser.storage.local.get('pvGroups');
	if (stored.pvGroups) {
		const found = stored.pvGroups.find(g => g.id === groupId);
		if (found) {
			unlock = await groupLock.lock();
			let recheck = groups.find(g => g.id === groupId && g.windowId === windowId);
			if (recheck) {
				await unlock();
				return recheck;
			}
			const clone = JSON.parse(JSON.stringify(found));
			clone.windowId = windowId;
			groups.push(clone);
			if (clone.id > groupUuid) groupUuid = clone.id;
			await saveGroups();
			await unlock();
			return clone;
		}
	}

	// Try archived groups (windows closed during this session) and reclaim
	const archivedStore = await browser.storage.local.get('pvArchivedGroups');
	if (archivedStore.pvArchivedGroups) {
		const found = archivedStore.pvArchivedGroups.find(g => g.id === groupId);
		if (found) {
			unlock = await groupLock.lock();
			let recheck = groups.find(g => g.id === groupId && g.windowId === windowId);
			if (recheck) {
				await unlock();
				return recheck;
			}
			const clone = JSON.parse(JSON.stringify(found));
			clone.windowId = windowId;
			groups.push(clone);
			if (clone.id > groupUuid) groupUuid = clone.id;
			const remaining = archivedStore.pvArchivedGroups.filter(g => g.id !== groupId);
			await browser.storage.local.set({ pvArchivedGroups: remaining });
			await saveGroups();
			await unlock();
			return clone;
		}
	}

	// Create minimal group as last resort
	unlock = await groupLock.lock();
	let recheck = groups.find(g => g.id === groupId && g.windowId === windowId);
	if (recheck) {
		await unlock();
		return recheck;
	}
	const group = {
		cookieStoreId:  'firefox-default',
		id:             groupId,
		sessionStorage: {},
		title:          browser.i18n.getMessage('defaultGroupName'),
		windowId:       windowId,
		lastAccessed:   Date.now()
	};
	groups.push(group);
	if (groupId > groupUuid) groupUuid = groupId;
	await saveGroups();
	await unlock();
	return group;
}

// Find a groupId in a set of archived (closed-window) groups by tab URL.
function matchArchivedUrl(archived, url) {
	const found = archived.find(g => g.tabUrls && g.tabUrls.includes(url));
	return found ? found.id : undefined;
}

// When a window is closed, move its groups (with their tab URLs) into the
// archive so they can be reclaimed if the window is later restored.
async function archiveRemovedGroups(removedGroups) {
	const stored = await browser.storage.local.get('pvUrlMap');
	const urlMap = stored.pvUrlMap || [];

	const clones = removedGroups.map(group => {
		const clone = JSON.parse(JSON.stringify(group));
		clone.tabUrls = urlMap
			.filter(entry => entry.groupId === group.id)
			.map(entry => entry.url);
		return clone;
	});

	const arch = await browser.storage.local.get('pvArchivedGroups');
	const archived = (arch.pvArchivedGroups || []).filter(g => !clones.some(c => c.id === g.id));
	archived.push(...clones);
	await browser.storage.local.set({ pvArchivedGroups: archived });
}

export async function initialize() {
	// clean up any storage keys that might be corrupted; archived groups only
	// make sense within the current session (Recently Closed Windows)
	await browser.storage.local.remove([
		'pvArchivedGroups', 'pvActiveGroups', 'pvTabGroupMap', 'pvArchivedTabData', 'pvPendingGids'
	]);

	const windows = await browser.windows.getAll({populate: true});

	// 1: load groups from sessions API (preserved by Firefox for open windows)
	for (const window of windows) {
		let windowGroups = await browser.sessions.getWindowValue(window.id, 'groups');

		if (!windowGroups || windowGroups.length === 0) {
			const allGroupIds = new Set();
			if (window.tabs) {
				for (const tab of window.tabs) {
					const gid = await addon_tabs.getGroupId(tab.id);
					if (gid !== undefined && gid !== null && gid !== -1) {
						allGroupIds.add(gid);
					}
				}
			}
			const stored = await browser.storage.local.get('pvGroups');
			if (stored.pvGroups) {
				windowGroups = stored.pvGroups.filter(g => allGroupIds.has(g.id));
			}
		}

		if (!windowGroups) continue;

		for (let group of windowGroups) {
			group.windowId = window.id;
			if (group.id > groupUuid) {
				groupUuid = group.id;
			}
		}

		groups = groups.concat(windowGroups);
	}

	// 2: ensure every tab has a matching group (restore from pvGroups if needed)
	for (const window of windows) {
		if (!window.tabs) continue;
		for (const tab of window.tabs) {
			const gid = await addon_tabs.getGroupId(tab.id);
			if (gid !== undefined && gid !== null && gid !== -1) {
				await ensureGroupExists(gid, window.id);
			}
		}
	}

	// Activate first group for each window
	for (const window of windows) {
		const activeId = await getActiveId(window.id);
		const winGroups = groups.filter(g => g.windowId === window.id);
		if (!activeId && winGroups.length > 0) {
			const latest = Math.max(...winGroups.map(g => g.id));
			await setActiveId(window.id, latest);
		}
	}

	// 3: create default group for windows that still have none
	// (runs BEFORE tab event listeners, so created() finds a valid active group)
	for (const window of windows) {
		const winGroups = groups.filter(g => g.windowId === window.id);
		if (winGroups.length === 0) {
			const group = {
				cookieStoreId:  'firefox-default',
				id:             newGroupId(),
				sessionStorage: {},
				title:          browser.i18n.getMessage('defaultGroupName'),
				windowId:       window.id,
				lastAccessed:   Date.now()
			};
			groups.push(group);
			await setActiveId(window.id, group.id);
		}
	}

	browser.windows.onCreated.addListener(windowCreated);
	browser.windows.onRemoved.addListener(async (windowId) => {
		const removedGroups = groups.filter(group => group.windowId == windowId);
		if (removedGroups.length > 0) {
			try { await archiveRemovedGroups(removedGroups); } catch (e) {}
		}
		groups = groups.filter(group => group.windowId != windowId);
	});
}

function windowCreated(window) {
	if (backup.opening) return;

	// Authoritative recovery for a newly created/restored window. Runs after
	// the per-tab created() handlers so it can correct any fallback assignments.
	// Recovery order per tab: archived closed-window groups (URL) → extData →
	// active group.
	setTimeout(async () => {
		try {
			const tabs = await browser.tabs.query({windowId: window.id});

			// Snapshot the archive once so that reclaiming a group during the
			// loop (ensureGroupExists removes it from storage) doesn't affect
			// URL matching for the remaining tabs of the same group.
			const archivedStore = await browser.storage.local.get('pvArchivedGroups');
			const archived = archivedStore.pvArchivedGroups || [];

			for (const tab of tabs) {
				if (tab.pinned) continue;

				// Prefer the archive (closed-window URL map) over extData: for
				// windows restored from "Recently Closed Windows" the created()
				// handler already wrote a fallback groupId, which we must
				// override with the original group.
				let gid = matchArchivedUrl(archived, tab.url);
				if (gid === undefined || gid === null || gid === -1) {
					gid = await addon_tabs.getGroupId(tab.id);
				}
				if (gid === undefined || gid === null || gid === -1) continue;

				await ensureGroupExists(gid, window.id);
				await addon_tabs.setGroupId(tab.id, gid);
			}

			// assign any remaining groupless tabs to the active group
			for (const tab of tabs) {
				if (tab.pinned) continue;
				const gid = await addon_tabs.getGroupId(tab.id);
				if (gid === undefined || gid === null || gid === -1) {
					const active = await getActiveId(window.id);
					if (active !== undefined) {
						await addon_tabs.setGroupId(tab.id, active);
					}
				}
			}

			const activeId = await getActiveId(window.id);
			const winGroups = groups.filter(g => g.windowId === window.id);
			if (!activeId && winGroups.length > 0) {
				const latest = Math.max(...winGroups.map(g => g.id));
				await setActiveId(window.id, latest);
			}
			if (winGroups.length === 0) {
				await create({}, window.id);
			}
		} catch (error) {
			console.log('Error in windowCreated:', error);
		}
	}, 200);
}


export async function create(info = {}, currentWindowId) {

	info.windowId = info.windowId || currentWindowId;

	const group = {
		cookieStoreId:  info.cookieStoreId || 'firefox-default',
		id:             newGroupId(),
		sessionStorage: {},
		title:          info.title || browser.i18n.getMessage('defaultGroupName'),
		windowId:       info.windowId,

		lastAccessed: Date.now(), // temporary
	};

	let unlock = await groupLock.lock();

	groups.push(group);
	await saveGroups();

	await unlock();

	await setActiveId(group.windowId, group.id);

	if (info.hasOwnProperty('populate') && info.populate == true) {
		addon_tabs.create({groupId: group.id, windowId: group.windowId});
	}

	const sending = browser.runtime.sendMessage({event: 'browser.tabGroups.onCreated', group: sanitizeGroup(group)});
	      sending.catch(error => {});

	return sanitizeGroup(group);
}

export async function get(groupId) {
	let unlock = await groupLock.lock();
	const group = groups.find(group => group.id == groupId);
	await unlock();
	if (!group) throw Error(`Invalid group ID: ${groupId}`);
	return sanitizeGroup(group);
}


export async function query(info = {}, currentWindowId) {

	if (info.currentWindow == true) {
		info.windowId = currentWindowId;
	}

	let unlock = await groupLock.lock();
	let matchingGroups = groups;
	await unlock();

	if (info.hasOwnProperty('windowId')) {
		matchingGroups = matchingGroups.filter(group => group.windowId == info.windowId);
	}

	if (info.hasOwnProperty('id')) {
		matchingGroups = matchingGroups.filter(group => group.id == info.id);
	}

	if (info.hasOwnProperty('title')) {
		matchingGroups = matchingGroups.filter(group => group.title == info.title);
	}

	return matchingGroups.map(group => sanitizeGroup(group));
}


export async function remove(groupId) {

	let unlock = await groupLock.lock();
	const group = groups.find(group => group.id == groupId);
	await unlock();

	if (!group) {
		throw Error(`Invalid group ID: ${groupId}`);
	}

	// remove tabs in group
	const tabs = await browser.tabs.query({currentWindow: true});
	let tabsToRemove = [];

	for (const tab of tabs) {
		tab.groupId = await browser.sessions.getTabValue(tab.id, 'groupId');
		if (tab.groupId == groupId) {
			tabsToRemove.push(tab.id);
		}
	}
	await browser.tabs.remove(tabsToRemove);

	// check if tabs were removed and abort if not (beforeunload was called or something)
	for (const tabId of tabsToRemove) {
		try {
			const tab = await browser.tabs.get(tabId);
			return undefined;
		} catch (error) {
			// all good, tab was removed
		}
	}
	// ----

	unlock = await groupLock.lock();

	groups = groups.filter(_group => _group.id != group.id);
	await saveGroups();

	const windowGroups = groups.find(_group => _group.windowId == group.windowId);

	await unlock();

	const sending = browser.runtime.sendMessage({event: 'browser.tabGroups.onRemoved', groupId: groupId, removeInfo: {windowId: group.windowId}});
	      sending.catch(error => {});

	if (windowGroups == undefined) {
		await create({windowId: group.windowId});
	}

	return groupId;
}


export async function update(groupId, info = {}) {

	let unlock = await groupLock.lock();

	let group = groups.find(group => group.id == groupId);
	if (!group) {
		await unlock();
		throw Error(`Invalid group ID: ${groupId}`);
	}

	if (info.hasOwnProperty('title')) {
		group.title = info.title;
	}

	if (info.hasOwnProperty('rect')) {
		group.rect = info.rect;
	}

	group.lastAccessed = Date.now();

	await saveGroups();

	await unlock();

	const sending = browser.runtime.sendMessage({event: 'browser.tabGroups.onUpdated', group: sanitizeGroup(group)});
	      sending.catch(error => {});

	return sanitizeGroup(group);
}


export async function setGroupValue(groupId, key, value, appId) {

	value = JSON.stringify(value);

	let unlock = await groupLock.lock();

	let group = groups.find(group => group.id == groupId);
	if (!group) {
		await unlock();
		throw Error(`Invalid group ID: ${groupId}`);
	}

	if (!group.hasOwnProperty('sessionStorage')) {
		group.sessionStorage = {};
	}

	if (!group.sessionStorage.hasOwnProperty(appId)) {
		group.sessionStorage[appId] = {};
	}

	group.sessionStorage[appId][key] = value;

	await saveGroups();

	await unlock();

	return;
}


export async function getGroupValue(groupId, key, appId) {

	let unlock = await groupLock.lock();

	let group = groups.find(group => group.id == groupId);
	if (!group) {
		await unlock();
		throw Error(`Invalid group ID: ${groupId}`);
	}

	if (group.hasOwnProperty('sessionStorage')     &&
	    group.sessionStorage.hasOwnProperty(appId) &&
	    group.sessionStorage[appId].hasOwnProperty(key)) {

		let value;
		try {
			value = JSON.parse(group.sessionStorage[appId][key]);
		} catch (error) {
			value = undefined;
		}

		await unlock();

		return value;
	}

	await unlock();

	return undefined;
}


export async function removeGroupValue(groupId, key, appId) {

	let unlock = await groupLock.lock();

	let group = groups.find(group => group.id == groupId);
	if (!group) {
		await unlock();
		throw Error(`Invalid group ID: ${groupId}`);
	}

	if (group.hasOwnProperty('sessionStorage')     &&
	    group.sessionStorage.hasOwnProperty(appId) &&
	    group.sessionStorage[appId].hasOwnProperty(key)) {

		delete group.sessionStorage[appId][key];

		await saveGroups();

		await unlock();

		return;
	}

	await unlock();

	throw Error(`Invalid key: ${key}`);
}
