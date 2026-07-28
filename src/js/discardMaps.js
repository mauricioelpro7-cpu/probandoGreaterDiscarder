// @ts-check

const SCHEDULE_KEY = 'discardScheduled';
const DISCARDED_KEY = 'discardedIntentionally';

async function getMap(key) {
  const r = await chrome.storage.local.get([key]);
  return r[key] || {};
}

async function setMap(key, map) {
  await chrome.storage.local.set({ [key]: map });
}

export async function markScheduled(tab, whenMs) {
  const m = await getMap(SCHEDULE_KEY);
  m[String(tab.id)] = { tabId: tab.id, url: tab.url || '', scheduledAt: whenMs, retries: 0 };
  await setMap(SCHEDULE_KEY, m);
}

export async function getScheduledMeta(tabId) {
  const m = await getMap(SCHEDULE_KEY);
  return m[String(tabId)] || null;
}

export async function removeScheduled(tabId) {
  const m = await getMap(SCHEDULE_KEY);
  if (m[String(tabId)]) {
    delete m[String(tabId)];
    await setMap(SCHEDULE_KEY, m);
  }
}

export async function markDiscardedImmediate(tab) {
  const d = await getMap(DISCARDED_KEY);
  d[String(tab.id)] = { tabId: tab.id, url: tab.url || '', markedAt: Date.now() };
  await setMap(DISCARDED_KEY, d);
}

export async function unmarkAll(tabId) {
  await removeScheduled(tabId);
  const d = await getMap(DISCARDED_KEY);
  if (d[String(tabId)]) {
    delete d[String(tabId)];
    await setMap(DISCARDED_KEY, d);
  }
}

export async function isFlagged(tabId) {
  const s = await getMap(SCHEDULE_KEY);
  if (s[String(tabId)]) return true;
  const d = await getMap(DISCARDED_KEY);
  if (d[String(tabId)]) return true;
  return false;
}
