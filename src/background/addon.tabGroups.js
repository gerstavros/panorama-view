'use strict';

import * as core from './core.js'
import * as addon_tabs from './addon.tabs.js'
import * as backup from './backup.js'

import Mutex from '/common/mutex.js'

// internal
let groupUuid = 0;
let groups    = []; // active groups (currently open windows)
let archivedGroups = []; // groups from closed windows, kept for potential window restore
let groupLock = new Mutex();

// Storage keys for browser.storage.local (persistent, survives window close)
const STORAGE_GROUPS   = 'pvGroups';
const STORAGE_ARCHIVED = 'pvArchivedGroups';
const STORAGE_ACTIVE   = 'pvActiveGroups';
const STORAGE_TABMAP   = 'pvArchivedTabData'; // tab URL → groupId mapping for archived windows

function newGroupId() {
	return groupUuid += 1;
}

async function saveGroups() {
	await browser.storage.local.set({
		[STORAGE_GROUPS]:   groups,
		[STORAGE_ARCHIVED]: archivedGroups
	});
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

	let data = await browser.storage.local.get(STORAGE_ACTIVE);
	let activeGroups = data[STORAGE_ACTIVE] || {};
	activeGroups[String(windowId)] = groupId;
	await browser.storage.local.set({ [STORAGE_ACTIVE]: activeGroups });
}

export async function getActiveId(windowId) {
	let data = await browser.storage.local.get(STORAGE_ACTIVE);
	let activeGroups = data[STORAGE_ACTIVE] || {};
	return activeGroups[String(windowId)];
}

// ----

export async function initialize() {
	// Load from persistent storage
	const stored = await browser.storage.local.get([STORAGE_GROUPS, STORAGE_ARCHIVED]);

	if (stored[STORAGE_GROUPS]) {
		groups = stored[STORAGE_GROUPS];
		for (const group of groups) {
			if (group.id > groupUuid) {
				groupUuid = group.id;
			}
		}
	}

	if (stored[STORAGE_ARCHIVED]) {
		archivedGroups = stored[STORAGE_ARCHIVED];
		for (const group of archivedGroups) {
			if (group.id > groupUuid) {
				groupUuid = group.id;
			}
		}
	}

	// Reclaim archived groups for any restored windows
	const windows = await browser.windows.getAll({populate: true});
	const openWindowIds = new Set(windows.map(w => w.id));

	for (const window of windows) {
		await reclaimArchivedGroupsForWindow(window, true);
	}

	// Remove groups for windows that no longer exist (and weren't reclaimed)
	groups = groups.filter(g => openWindowIds.has(g.windowId));

	// Migrate from old per-window session storage (for users upgrading)
	for (const window of windows) {
		const windowHasGroups = groups.some(g => g.windowId === window.id);
		if (!windowHasGroups) {
			let oldGroups = await browser.sessions.getWindowValue(window.id, 'groups');
			if (oldGroups && oldGroups.length > 0) {
				for (const group of oldGroups) {
					group.windowId = window.id;
					if (group.id > groupUuid) groupUuid = group.id;
				}
				groups = groups.concat(oldGroups);
			}
		}
	}

	// Clean up archived groups that are too old (older than 7 days)
	const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
	archivedGroups = archivedGroups.filter(g => (g.lastAccessed || 0) > weekAgo);

	// Save everything back
	await saveGroups();

	// Clean up old tab mapping data too
	const tabData = await browser.storage.local.get(STORAGE_TABMAP);
	if (tabData[STORAGE_TABMAP]) {
		// Only keep tab data whose groups are still archived
		const archivedGroupIds = new Set(archivedGroups.map(g => g.id));
		const filtered = tabData[STORAGE_TABMAP].filter(entry => archivedGroupIds.has(entry.groupId));
		await browser.storage.local.set({ [STORAGE_TABMAP]: filtered });
	}

	// Migrate active groups from old sessions storage
	for (const window of windows) {
		const existingActive = await getActiveId(window.id);
		if (existingActive === undefined || existingActive === null) {
			const oldActive = await browser.sessions.getWindowValue(window.id, 'activeGroup');
			if (oldActive) {
				await setActiveId(window.id, oldActive);
			}
		}
	}

	// Set up listeners
	browser.windows.onCreated.addListener(windowCreated);
	browser.windows.onRemoved.addListener(async(windowId) => {
		// Save tab data for potential window restore
		// (sessions.getTabValue is tied to tab ID and is lost on restore)
		await captureWindowTabData(windowId);

		// Move groups to archived instead of deleting (preserves for window restore)
		const removedGroups = groups.filter(group => group.windowId == windowId);
		if (removedGroups.length > 0) {
			archivedGroups = archivedGroups.concat(removedGroups);
		}
		groups = groups.filter(group => group.windowId != windowId);
		await saveGroups();
	});
}


function windowCreated(window) {
	if (!backup.opening) {
		create({}, window.id);

		// Try to reclaim archived groups after a short delay
		// (tabs may still be restoring, give them time to appear)
		setTimeout(async () => {
			try {
				const existingGroups = await query({windowId: window.id});
				if (existingGroups.length > 1) return; // already has groups beyond the default

				const reclaimed = await reclaimArchivedGroupsForWindow(window, true);
				if (!reclaimed) return; // no groups reclaimed

				// Remove the default group if empty
				const defaultGroup = groups.find(g => {
					return g.windowId === window.id && g.id !== reclaimed[0].id;
				});
				if (defaultGroup) {
					const defaultTabs = await browser.tabs.query({windowId: window.id});
					let defaultTabCount = 0;
					for (const tab of defaultTabs) {
						const gid = await browser.sessions.getTabValue(tab.id, 'groupId');
						if (gid === defaultGroup.id) defaultTabCount++;
					}
					if (defaultTabCount === 0) {
						groups = groups.filter(g => g.id !== defaultGroup.id);
						await saveGroups();
					}
				}
			} catch (error) {
				console.log('Error in windowCreated reclaim:', error);
			}
		}, 300);
	}
}


// Save tab→groupId mapping for a window being closed.
// Uses URL + cookieStoreId as key since tab IDs change on window restore.
async function captureWindowTabData(windowId) {
	const tabs = await browser.tabs.query({windowId: windowId});
	if (tabs.length === 0) return;

	const entries = [];
	for (const tab of tabs) {
		const groupId = await addon_tabs.getGroupId(tab.id);
		entries.push({
			url:           tab.url,
			cookieStoreId: tab.cookieStoreId,
			index:         tab.index,
			groupId:       groupId
		});
	}

	// Append to existing archived tab data
	const stored = await browser.storage.local.get(STORAGE_TABMAP);
	const existing = stored[STORAGE_TABMAP] || [];
	existing.push(...entries);
	await browser.storage.local.set({ [STORAGE_TABMAP]: existing });
}


// Reclaim archived groups for a restored window by matching tabs via URL + cookieStoreId.
// Returns array of reclaimed groups or null if none.
async function reclaimArchivedGroupsForWindow(window, setTabGroupIds) {
	// Load archived tab mapping
	const stored = await browser.storage.local.get(STORAGE_TABMAP);
	const tabMapping = stored[STORAGE_TABMAP];
	if (!tabMapping || tabMapping.length === 0) return null;

	const tabs = await browser.tabs.query({windowId: window.id});
	if (tabs.length === 0) return null;

	// Match restored tabs to archived tab data
	const matchedGroupIds = new Set();

	for (const tab of tabs) {
		// Best match: exact URL + cookieStoreId
		const match = tabMapping.find(m =>
			m.url === tab.url &&
			m.cookieStoreId === tab.cookieStoreId &&
			m.groupId !== undefined && m.groupId !== null && m.groupId !== -1
		);

		if (match) {
			matchedGroupIds.add(match.groupId);
			if (setTabGroupIds) {
				await addon_tabs.setGroupId(tab.id, match.groupId);
			}
		}
	}

	if (matchedGroupIds.size === 0) return null;

	const reclaimed = archivedGroups.filter(g => matchedGroupIds.has(g.id));
	if (reclaimed.length === 0) return null;

	for (const g of reclaimed) {
		g.windowId = window.id;
		if (g.id > groupUuid) {
			groupUuid = g.id;
		}
	}

	groups = groups.concat(reclaimed);
	archivedGroups = archivedGroups.filter(g => !matchedGroupIds.has(g.id));

	// Remove used entries from tab mapping
	const remaining = tabMapping.filter(m => !matchedGroupIds.has(m.groupId));
	await browser.storage.local.set({ [STORAGE_TABMAP]: remaining });

	await saveGroups();

	// Restore active group for this window
	const activeId = await getActiveId(window.id);
	if (activeId && matchedGroupIds.has(activeId)) {
		core.toggleVisibleTabs(window.id, activeId);
	} else if (reclaimed.length > 0) {
		reclaimed.sort((a, b) => b.lastAccessed - a.lastAccessed);
		await setActiveId(window.id, reclaimed[0].id);
		core.toggleVisibleTabs(window.id, reclaimed[0].id);
	}

	return reclaimed;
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