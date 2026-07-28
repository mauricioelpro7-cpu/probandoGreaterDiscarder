// @ts-check
/// <reference lib="webworker" />

import  { storage }           from './storage.js';
import  { tabStates }         from './tabStates.js';
import  { log, warn, DEBUG }  from './log.js';
import { markScheduled, markDiscardedImmediate, unmarkAll, isFlagged, getScheduledMeta, removeScheduled } from './discardMaps.js';

'use strict';

const CURRENT_TAB_ID      = 'currentTabId';
const PREVIOUS_TAB_ID     = 'previousTabId';
const TEMPORARY_WHITELIST = 'temporaryWhitelist';

const extensionActiveIcon = '/img/icon19.png';
const extensionPausedIcon = '/img/icon19b.png';

const noop                = function() {};

log('Extension loading...');

// initialize global state vars
var chargingMode          = false;
var startupDone           = false;

log('Registering listeners...');

if (typeof self != 'undefined' && self instanceof ServiceWorkerGlobalScope) {
  self.addEventListener("install", (event) => {
    log('1 service worker install');
  });
}

chrome.runtime.onInstalled.addListener(function() {
  log('2 runtime.onInstalled');

  storage.getOptions(function (options) {
    if (options[storage.ADD_CONTEXT]) {
      buildContextMenu(true, options[storage.ADD_DISCARDS]);
    }
  });

  if (DEBUG) {
    setTimeout(() => {
      chrome.tabs.create({ url: `${getSuspendURL()}#ttl=Google+1&uri=https://www.google.com` });
      chrome.tabs.create({ url: `${getSuspendURL()}#ttl=Google+2&uri=https://www.google.com` });
      chrome.tabs.create({ url: `${getSuspendURL()}#ttl=Google+3&uri=https://www.google.com` });
      chrome.tabs.create({ url: `${getSuspendURL()}#ttl=GitHub+1&uri=https://www.github.com` });
      chrome.tabs.create({ url: `${getSuspendURL()}#ttl=GitHub+2&uri=https://www.github.com` });
      chrome.tabs.create({ url: `${getSuspendURL()}#ttl=GitHub+3&uri=https://www.github.com` });
      createTab('profiler');
    }, 200);
  }

});

if (typeof self != 'undefined' && self instanceof ServiceWorkerGlobalScope) {
  self.addEventListener("activate", (event) => {
    log('3 service worker activate');
    startupDiscard();
  });
}

chrome.runtime.onStartup.addListener(function () {
  log('4 runtime.onStartup');

  chrome.alarms.clearAll(function () {
    asyncSessionSet({ [TEMPORARY_WHITELIST]: {} });
    tabStates.clearTabStates(function () {
      chrome.tabs.query({active: true, currentWindow: true}, function (tabs) {
        if (tabs.length > 0) {
          asyncSessionSet({ [CURRENT_TAB_ID]: tabs[0].id })
        }
      });
    });
  });

  startupDiscard();

});

chrome.alarms.onAlarm.addListener(function (alarm) {
  log('onAlarm', alarm);

  (async () => {
    const tabId = parseInt(alarm.name, 10);
    const meta = await getScheduledMeta(tabId);
    if (!meta) return;
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) { await removeScheduled(tabId); return; }
    if (meta.url && tab.url !== meta.url) { await removeScheduled(tabId); return; }

    // Mark immediately as intentionally discarded and DO NOT touch the tab afterwards.
    await markDiscardedImmediate(tab);
    await removeScheduled(tabId);
    log('Marked tab as intentionally discarded', tabId);

    // NOTE: per design, we DO NOT reattempt aggressive discards here to avoid waking tabs.
  })();
});

// @ts-ignore
const getBattery = navigator.getBattery;
//listen for changes to battery state
if (getBattery) {
  getBattery().then(function(battery) {

    chargingMode = battery.charging;
    battery.onchargingchange = function () {
      chargingMode = battery.charging;
      log('Battery state updated', chargingMode);
    };
  });
}

//listen for changes to tab states
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'loading') {
    return;
  }
  else if (isDiscarded(tab)) {
    return;
  }

  chrome.alarms.get(String(tab.id), (alarm) => {

    if (!alarm && changeInfo.status === 'complete') {
      resetTabTimer(tab);
    }

    else if (changeInfo.audible === false) {
      log('tab finished playing audio. restarting timer: ' + tab.id);
      resetTabTimer(tab);
    }

  });
});

//add message and command listeners
chrome.runtime.onMessage.addListener(messageRequestListener);
chrome.commands.onCommand.addListener(commandListener);
chrome.contextMenus.onClicked.addListener(contextMenuListener);

chrome.tabs.onActivated.addListener(async function (activeInfo) {
  var tabId = activeInfo.tabId;
  // If the user activated the tab, remove any scheduled/discarded flags for it
  await unmarkAll(tabId);

  var lastTabId = await asyncSessionGet(CURRENT_TAB_ID);

  // clear timer on current tab
  clearTabTimer(tabId);

  // reset timer on tab that lost focus
  if (lastTabId) {
    chrome.tabs.get(parseInt(lastTabId), function (lastTab) {
      if (chrome.runtime.lastError) {
        log(chrome.runtime.lastError.message);
      }
      else {
        resetTabTimer(lastTab);
      }
    });
  }
  asyncSessionSet({
    [CURRENT_TAB_ID]: tabId,
    [PREVIOUS_TAB_ID]: lastTabId,
  });
});

// cleanup flags when tab closed
chrome.tabs.onRemoved.addListener(async function(tabId) {
  await unmarkAll(tabId);
});

log('Done registering listeners.');


function startupDiscard() {
  if (!startupDone) {
    startupDone = true;
    setTimeout(() => {
      scanAllTabsAtStartup();
    }, 1000);
  }
}

async function asyncSessionGet(name) {
  const ret = ( await chrome.storage.session.get([ name ]) ) [ name ];
  return ret;
}

async function asyncSessionSet(obj) {
  chrome.storage.session.set(obj);
}

/**
 * @param {chrome.tabs.Tab}     tab
 */
function isDiscarded(tab) {
  return tab.discarded;
}

/**
 * @param {chrome.tabs.Tab}     tab
 */
function isSpecialTab(tab) {
  const url = tab.url ?? '';

  return (
      url.startsWith('chrome-devtools:') ||
      url.startsWith('chrome-extension:') ||
      url.startsWith('chrome:') ||
      url.startsWith('edge:') ||
      url.startsWith('extension:') ||
      url.startsWith('file:') ||
      url.indexOf('chrome.google.com/webstore') >= 0
  );
}

const openTabManager = {
  'options'   : { tabId: 0, url: chrome.runtime.getURL('html/options.html') },
  'profiler'  : { tabId: 0, url: chrome.runtime.getURL('html/profiler.html') },
  'discards'  : { tabId: 0, url: 'chrome://discards/' },
}

function createTab(name) {
  chrome.tabs.create( { url:openTabManager[name].url }, function(tab) {
    openTabManager[name].tabId = tab.id ?? 0;
  } );
}

function openTab(name) {
  if(openTabManager[name].tabId) {
    chrome.tabs.update(openTabManager[name].tabId, {active:true}, function(tab) {
      if (chrome.runtime.lastError || !tab) {
        createTab(name);
      }
    });
  }
  else {
    createTab(name);
  }
}

async function isExcluded(tab, options, tempWhitelist = null) {
  if (checkWhiteList(tab.url, options[storage.WHITELIST])) {
    return true;
  }
  else if (await checkTemporaryWhiteList(tab.id, tempWhitelist)) {
    return true;
  }
  else if (tab.active) {
    return true;
  }
  else if (isSpecialTab(tab)) {
    return true;
  }
  else if (options[storage.IGNORE_PINNED] && tab.pinned) {
    return true;
  }
  else if (options[storage.IGNORE_AUDIO] && tab.audible) {
    return true;
  }
  else {
    return false;
  }
}

async function getTemporaryWhitelist() {
  const tempWhitelist = await asyncSessionGet(TEMPORARY_WHITELIST);
  log('getTemporaryWhitelist', tempWhitelist);
  return tempWhitelist ?? {};
}

async function checkTemporaryWhiteList(tabId, tempWhitelist = null) {
  const list = tempWhitelist ?? await getTemporaryWhitelist();
  return list[tabId];
}

function checkWhiteList(url, whitelist) {
  const whitelistItems = whitelist ? whitelist.split(/[\s\n]+/) : [];
  const whitelisted = whitelistItems.some(function (item) {
    return testForMatch(item, url);
  });
  return whitelisted;
}
