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

async function saveGroups() {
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

	// Also mirror to persistent storage (survives window close/restore)
	// Include a URL→groupId mapping as fallback for window restore
	const urlMap = [];
	const allWindows = await browser.windows.getAll({populate: true});
	for (const w of allWindows) {
		for (const tab of w.tabs) {
			const groupId = await addon_tabs.getGroupId(tab.id);
			urlMap.push({
				url:           tab.url,
				cookieStoreId: tab.cookieStoreId,
				groupId:       groupId
			});
		}
	}

	await browser.storage.local.set({ pvGroups: groups, pvUrlMap: urlMap });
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


export async function initialize() {
	// Clean up corrupted storage keys from previous buggy versions
	await browser.storage.local.remove([
		'pvArchivedGroups', 'pvActiveGroups', 'pvTabGroupMap', 'pvArchivedTabData'
	]);

	const windows = await browser.windows.getAll({populate: true});

	for (const window of windows) {
		let windowGroups = await browser.sessions.getWindowValue(window.id, 'groups');

		// If sessions has no groups (e.g. window was restored from history),
		// try persistent storage mirror
		if (!windowGroups || windowGroups.length === 0) {
			windowGroups = await tryRestoreFromStorage(window);
		}

		if (!windowGroups) continue;

		for (let group of windowGroups) {
			group.windowId = window.id;

			if (group.id > groupUuid) {
				groupUuid = group.id;
			}
		}

		if (windowGroups) {
			groups = groups.concat(windowGroups);
		}
	}

	// Second pass: check if any tabs have groupIds without matching groups
	// (sessions may have partial or corrupted data).
	// This handles the case where some groups were lost from sessions
	// but the tabs still reference them.
	for (const window of windows) {
		const existingIds = new Set(groups.filter(g => g.windowId === window.id).map(g => g.id));
		const missingIds = new Set();

		for (const tab of window.tabs) {
			const gid = await addon_tabs.getGroupId(tab.id);
			if (gid !== undefined && gid !== null && gid !== -1 && !existingIds.has(gid)) {
				missingIds.add(gid);
			}
		}

		if (missingIds.size === 0) continue;

		// Try to find missing groups in persistent storage
		const stored = await browser.storage.local.get('pvGroups');
		if (stored.pvGroups) {
			const recovered = stored.pvGroups.filter(g => missingIds.has(g.id));
			if (recovered.length > 0) {
				for (const g of recovered) {
					g.windowId = window.id;
					if (g.id > groupUuid) groupUuid = g.id;
				}
				groups = groups.concat(recovered);
			}
		}

		// For any still-missing groupIds, create minimal groups
		const stillMissing = [...missingIds].filter(id => !groups.some(g => g.windowId === window.id && g.id === id));
		for (const gid of stillMissing) {
			const group = {
				cookieStoreId:  'firefox-default',
				id:             gid,
				sessionStorage: {},
				title:          browser.i18n.getMessage('defaultGroupName'),
				windowId:       window.id,
				lastAccessed:   Date.now()
			};
			groups.push(group);
			if (gid > groupUuid) groupUuid = gid;
		}
	}

	browser.windows.onCreated.addListener(windowCreated);
	browser.windows.onRemoved.addListener(windowId => {
		groups = groups.filter(group => group.windowId != windowId);
	});
}


// Try to restore groups for a window when sessions data is missing
// (e.g. window restored from Recently Closed Windows with a new window ID).
// First tries persistent pvGroups mirror; if that fails (e.g. corrupted data
// from a previous version), reconstructs groups from tabs' own groupIds
// (preserved by Firefox session restore as setTabValue extData).
async function tryRestoreFromStorage(window) {
	const tabs = await browser.tabs.query({windowId: window.id});
	if (tabs.length === 0) return null;

	// Collect current groupIds from tabs.
	// If the created() handler overwrote a tab's original groupId, the
	// original value was saved to pvPendingGids — use that instead.
	const pendingStore = await browser.storage.local.get('pvPendingGids');
	const pendingMap = pendingStore.pvPendingGids || {};

	// Collect original groupIds (from pendingMap if available, else from sessions)
	const tabGroupIds = new Set();
	for (const tab of tabs) {
		const savedOriginal = pendingMap[String(tab.id)];
		if (savedOriginal !== undefined && savedOriginal !== null && savedOriginal !== -1) {
			tabGroupIds.add(savedOriginal);
		} else {
			const groupId = await addon_tabs.getGroupId(tab.id);
			if (groupId !== undefined && groupId !== null && groupId !== -1) {
				tabGroupIds.add(groupId);
			}
		}
	}

	if (tabGroupIds.size === 0) return null;

	// Override tab groupIds with the original values
	for (const tab of tabs) {
		const savedOriginal = pendingMap[String(tab.id)];
		if (savedOriginal !== undefined && savedOriginal !== null && savedOriginal !== -1) {
			await addon_tabs.setGroupId(tab.id, savedOriginal);
		}
	}

	// Clean up pending map (used entries + stale older than 5 minutes)
	const cutoff = Date.now() - 5 * 60 * 1000;
	const fresh = {};
	for (const [key, val] of Object.entries(pendingMap)) {
		// Only keep entries for tabs NOT in this window
		if (!tabs.some(t => String(t.id) === key)) {
			fresh[key] = val;
		}
	}
	await browser.storage.local.set({ pvPendingGids: fresh });

	// Try to find matching groups from persistent storage mirror
	const stored = await browser.storage.local.get(['pvGroups', 'pvUrlMap']);
	let matched = [];

	if (stored.pvGroups && stored.pvGroups.length > 0) {
		matched = stored.pvGroups.filter(g => tabGroupIds.has(g.id));
		for (const g of matched) {
			g.windowId = window.id;
			if (g.id > groupUuid) groupUuid = g.id;
		}
	}

	const matchedIds = new Set(matched.map(g => g.id));



	// For any unmatched groupId, create a minimal group on the fly
	for (const gid of tabGroupIds) {
		if (!matchedIds.has(gid)) {
			const group = {
				cookieStoreId:  'firefox-default',
				id:             gid,
				sessionStorage: {},
				title:          browser.i18n.getMessage('defaultGroupName'),
				windowId:       window.id,
				lastAccessed:   Date.now()
			};
			matched.push(group);
			if (gid > groupUuid) groupUuid = gid;
		}
	}

	groups = groups.concat(matched);

	// Restore active group
	const allGroupIds = new Set(matched.map(g => g.id));
	const activeId = await getActiveId(window.id);
	if (activeId && allGroupIds.has(activeId)) {
		core.toggleVisibleTabs(window.id, activeId);
	} else if (allGroupIds.size > 0) {
		const latestId = Math.max(...allGroupIds);
		await setActiveId(window.id, latestId);
		core.toggleVisibleTabs(window.id, latestId);
	}

	return matched;
}


function windowCreated(window) {
	if (!backup.opening) {
		// Run restore BEFORE creating default group, so that the created()
		// handler for restored tabs finds the correct groups in the array.
		setTimeout(async () => {
			try {
				const reclaimed = await tryRestoreFromStorage(window);

				if (reclaimed && reclaimed.length > 0) {
					// Groups were restored
					return;
				}

				// No restored groups: create a default group for this window
				const existing = await query({windowId: window.id});
				if (existing.length === 0) {
					await create({}, window.id);
				}
			} catch (error) {
				console.log('Error in windowCreated:', error);
			}
		}, 50);
	}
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