
'use strict';

function sleep(ms) {
	return new Promise(resolve => setTimeout(resolve, ms));
}

export function setGroupId(tabId, groupId) {
	return browser.sessions.setTabValue(tabId, 'groupId', groupId);
}

export function getGroupId(tabId) {
	return browser.sessions.getTabValue(tabId, 'groupId');
}

export async function getGroupIdTimeout(tabId, timeout) {
	let groupId = undefined;
	let elapsed = 0;
	let delay = 5;
	while (groupId == undefined && elapsed < timeout) {
		groupId = await browser.sessions.getTabValue(tabId, 'groupId');
		if (groupId == undefined) {
			await sleep(delay);
			elapsed += delay;
			delay = Math.min(delay * 2, 50);
		}
	}
	return groupId;
}

// ----
// Persistent URL→groupId mapping.
//
// getTabValue() is unreliable for tabs restored from a previous session or a
// closed window, so we mirror each tab's group membership (keyed by URL +
// cookieStoreId) into browser.storage.local. This snapshot is built from live
// tabs only, while getTabValue() still returns valid data, and is later used
// by windowCreated()/created() to recover groups after a window is restored.
// ----

async function rebuildUrlMap() {
	const allWindows = await browser.windows.getAll({populate: true});
	const urlMap = [];

	for (const w of allWindows) {
		for (const tab of w.tabs) {
			const groupId = await getGroupId(tab.id);
			if (groupId === undefined || groupId === null || groupId === -1) continue;
			if (!tab.url || !tab.url.startsWith('http')) continue;
			urlMap.push({
				url:           tab.url,
				cookieStoreId: tab.cookieStoreId,
				groupId:       groupId
			});
		}
	}

	await browser.storage.local.set({ pvUrlMap: urlMap });
}

let urlMapTimer = null;

export function scheduleUrlMapRefresh() {
	if (urlMapTimer) clearTimeout(urlMapTimer);
	urlMapTimer = setTimeout(async () => {
		urlMapTimer = null;
		try { await rebuildUrlMap(); } catch (e) {}
	}, 300);
}

export async function findGroupIdByUrl(url, cookieStoreId) {
	const stored = await browser.storage.local.get('pvUrlMap');
	if (!stored.pvUrlMap || !Array.isArray(stored.pvUrlMap)) return undefined;
	const match = stored.pvUrlMap.find(entry => entry.url === url && entry.cookieStoreId === cookieStoreId);
	return match ? match.groupId : undefined;
}


export async function create(info) {

	let groupId = undefined;

	if (info.hasOwnProperty('groupId')) {
		groupId = info.groupId;
		delete info.groupId;
	}

	let tab;
	try {
		tab = await browser.tabs.create(info);
	} catch (error) {
		throw Error(error);
	}

	// wait for onCreated to add a groupId if none is set
	if (groupId == undefined) {
		groupId = await getGroupIdTimeout(tab.id, 100); // random timeout
	}

	setGroupId(tab.id, groupId);
	tab.groupId = groupId;
	scheduleUrlMapRefresh();

	return tab;
}


export async function get(tabId) {

	let tab;
	try {
		tab = await browser.tabs.get(tabId);
	} catch (error) {
		throw Error(error);
	}

	tab.groupId = await getGroupIdTimeout(tab.id, 100);

	return tab;
}


export async function move(tabIds, info) {

	let groupId = undefined;

	if (info.hasOwnProperty('groupId')) {
		groupId = info.groupId;
		delete info.groupId;
	}

	let tabs;
	try {
		tabs = await browser.tabs.move(tabIds, info);
	} catch (error) {
		throw Error(error);
	}

	if (groupId != undefined) {
		if (Array.isArray(tabIds)) {
			await Promise.all(tabIds.map(async(tabId) => {
				await setGroupId(tabId, groupId);
			}));
		} else {
			await setGroupId(tabIds, groupId);
		}
	}

	if (groupId != undefined) {
		for (let tab of tabs) {
			tab.groupId = groupId;
		}
	} else {
		await Promise.all(tabs.map(async(tab) => {
			tab.groupId = await getGroupId(tab.id);
		}));
	}

	scheduleUrlMapRefresh();

	return tabs;
}


export async function query(info) {

	let groupId = undefined;

	if (info.hasOwnProperty('groupId')) {
		groupId = info.groupId;
		delete info.groupId;
	}

	let tabs;
	try {
		tabs = await browser.tabs.query(info);
	} catch (error) {
		throw Error(error);
	}

	await Promise.all(tabs.map(async(tab) => {
		tab.groupId = await getGroupId(tab.id);
	}));

	if (groupId != undefined) {
		tabs = tabs.filter(tab => (tab.groupId == groupId));
	}

	return tabs;
}
