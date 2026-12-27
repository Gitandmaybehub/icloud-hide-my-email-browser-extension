/* eslint-env es2020 */
// Tests for the background script. They load the real TypeScript source
// with a fake `webextension-polyfill` and a fake `fetch`, so nothing talks
// to a real browser or to iCloud.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');

// Compile .ts files on the fly when they are required.
require.extensions['.ts'] = (module, filename) => {
  const source = fs.readFileSync(filename, 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.React,
      esModuleInterop: true,
    },
    fileName: filename,
  });
  module._compile(outputText, filename);
};

const SETUP_URL = 'https://setup.icloud.com/setup/ws/1';
const WEBSERVICES = {
  premiummailsettings: {
    url: 'https://p1-maildomainws.icloud.com',
    status: 'active',
  },
};

const listeners = {
  onMessage: [],
  onInstalled: [],
  onResponseStarted: [],
  onContextMenuClicked: [],
};
const sentToTabs = [];
const fetchedUrls = [];
let acceptsInput;
let menu;
let storage = {};
let activeTabId;
// Tabs whose page cannot receive messages (no content script loaded).
let deadTabIds = [];

const fakeBrowser = {
  runtime: {
    id: 'test-extension-id',
    getURL: (p) => `chrome-extension://test-extension-id/${p}`,
    onMessage: { addListener: (fn) => listeners.onMessage.push(fn) },
    onInstalled: { addListener: (fn) => listeners.onInstalled.push(fn) },
  },
  tabs: {
    query: async () => [{ id: activeTabId }],
    sendMessage: async (tabId, message) => {
      if (deadTabIds.includes(tabId)) {
        throw new Error('Could not establish connection.');
      }
      sentToTabs.push({ tabId, message });
      return acceptsInput;
    },
  },
  storage: {
    local: {
      get: async (key) => ({ [key]: storage[key] }),
      set: async (items) => {
        storage = { ...storage, ...items };
      },
      remove: async (key) => {
        const next = { ...storage };
        delete next[key];
        storage = next;
      },
    },
    onChanged: { addListener: () => undefined },
  },
  contextMenus: {
    create: (item, callback) => {
      menu = item;
      callback();
    },
    update: async (id, changes) => {
      menu = { ...menu, ...changes };
    },
    onClicked: {
      addListener: (fn) => listeners.onContextMenuClicked.push(fn),
    },
  },
  webRequest: {
    onResponseStarted: {
      addListener: (fn, filter) =>
        listeners.onResponseStarted.push({ fn, filter }),
    },
  },
  notifications: { create: async () => undefined },
};

const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'webextension-polyfill') {
    return fakeBrowser;
  }
  return originalLoad.call(this, request, ...rest);
};

// 'ok': iCloud answers normally. 'signedOut': iCloud says the session is
// not valid. 'offline': iCloud cannot be reached at all.
let icloud = 'ok';

global.fetch = async (url) => {
  fetchedUrls.push(url);
  if (icloud === 'offline') {
    throw new TypeError('Failed to fetch');
  }
  const json = (body) => ({ ok: true, status: 200, json: async () => body });
  if (url.endsWith('/validate')) {
    if (typeof icloud === 'number') return { ok: false, status: icloud };
    if (icloud === 'signedOut') {
      return { ok: false, status: 421, json: async () => ({}) };
    }
    return json({ webservices: WEBSERVICES });
  }
  if (url.endsWith('/hme/generate')) {
    return json({ success: true, result: { hme: 'new@icloud.com' } });
  }
  if (url.endsWith('/hme/reserve')) {
    return json({ success: true, result: { hme: { hme: 'new@icloud.com' } } });
  }
  return { ok: false, status: 404, json: async () => ({}) };
};

const srcDir = path.join(__dirname, '..', 'src');
const { MessageType } = require(path.join(srcDir, 'messages.ts'));
const { default: ICloudClient } = require(path.join(srcDir, 'iCloudClient.ts'));
const { SIGNED_OUT_CTA_COPY } = require(path.join(
  srcDir,
  'pages',
  'Background',
  'constants.ts'
));
require(path.join(srcDir, 'pages', 'Background', 'index.ts'));

const onMessage = (message, sender) => listeners.onMessage[0](message, sender);

beforeEach(() => {
  sentToTabs.length = 0;
  fetchedUrls.length = 0;
  acceptsInput = true;
  activeTabId = 99;
  icloud = 'ok';
  deadTabIds = [];
  storage = {
    clientState: { setupUrl: SETUP_URL, webservices: WEBSERVICES },
  };
});

test('a new address is sent back to the tab that asked for it', async () => {
  // The person asked from tab 7 but has since switched to tab 99.
  await onMessage(
    { type: MessageType.GenerateRequest, data: 'button-1' },
    { tab: { id: 7 } }
  );

  assert.equal(sentToTabs.length, 1);
  assert.equal(sentToTabs[0].tabId, 7);
  assert.equal(sentToTabs[0].message.type, MessageType.GenerateResponse);
  assert.equal(sentToTabs[0].message.data.hme, 'new@icloud.com');
});

test('a reserved address is sent back to the tab that asked for it', async () => {
  await onMessage(
    {
      type: MessageType.ReservationRequest,
      data: { hme: 'new@icloud.com', label: 'shop.com', elementId: 'b-1' },
    },
    { tab: { id: 7 } }
  );

  assert.equal(sentToTabs.length, 1);
  assert.equal(sentToTabs[0].tabId, 7);
  assert.equal(sentToTabs[0].message.type, MessageType.ReservationResponse);
  assert.equal(sentToTabs[0].message.data.hme, 'new@icloud.com');
});

test('checkAuthentication tells signed out apart from offline', async () => {
  const client = new ICloudClient(SETUP_URL);

  icloud = 'ok';
  assert.equal(await client.checkAuthentication(), true);
  icloud = 'signedOut';
  assert.equal(await client.checkAuthentication(), false);
  icloud = 'offline';
  assert.equal(await client.checkAuthentication(), undefined);
  assert.equal(await client.isAuthenticated(), false);
});

test('being offline does not throw away the saved iCloud sign-in', async () => {
  icloud = 'offline';

  await onMessage(
    { type: MessageType.GenerateRequest, data: 'button-1' },
    { tab: { id: 7 } }
  );

  assert.deepEqual(storage.clientState, {
    setupUrl: SETUP_URL,
    webservices: WEBSERVICES,
  });
  assert.equal(sentToTabs.length, 1);
  assert.notEqual(sentToTabs[0].message.data.error, undefined);
  assert.notEqual(sentToTabs[0].message.data.error, SIGNED_OUT_CTA_COPY);
});

test('a session iCloud rejects still signs the extension out', async () => {
  icloud = 'signedOut';

  await onMessage(
    { type: MessageType.GenerateRequest, data: 'button-1' },
    { tab: { id: 7 } }
  );

  assert.equal(storage.clientState, undefined);
  assert.equal(sentToTabs[0].message.data.error, SIGNED_OUT_CTA_COPY);
});

const responseListener = (urlPart) =>
  listeners.onResponseStarted.find(({ filter }) =>
    filter.urls.some((u) => u.includes(urlPart))
  ).fn;

test('a failed icloud.com sign-out keeps the extension signed in', async () => {
  await responseListener('/logout')({
    statusCode: 500,
    url: `${SETUP_URL}/logout`,
  });

  assert.deepEqual(storage.clientState, {
    setupUrl: SETUP_URL,
    webservices: WEBSERVICES,
  });
});

test('a successful icloud.com sign-out signs the extension out', async () => {
  await responseListener('/logout')({
    statusCode: 200,
    url: `${SETUP_URL}/logout`,
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(storage.clientState, undefined);
});

test('a failed icloud.com sign-in is not checked with iCloud', async () => {
  await responseListener('/accountLogin')({
    statusCode: 409,
    url: `${SETUP_URL}/accountLogin`,
  });

  assert.equal(fetchedUrls.length, 0);
});

const CONTEXT_MENU_ITEM_ID = 'test-extension-id/hme_generation_and_reservation';

test('right-click fills the email box with a reserved address', async () => {
  await listeners.onContextMenuClicked[0](
    { menuItemId: CONTEXT_MENU_ITEM_ID, pageUrl: 'https://shop.com/signup' },
    { id: 7, url: 'https://shop.com/signup' }
  );

  assert.ok(fetchedUrls.some((u) => u.endsWith('/hme/reserve')));
  const last = sentToTabs[sentToTabs.length - 1];
  assert.equal(last.tabId, 7);
  assert.equal(last.message.data.text, 'new@icloud.com');
});

test('right-click does not reserve an address the page cannot receive', async () => {
  deadTabIds = [7];

  await listeners.onContextMenuClicked[0](
    { menuItemId: CONTEXT_MENU_ITEM_ID, pageUrl: 'https://shop.com/signup' },
    { id: 7, url: 'https://shop.com/signup' }
  );

  assert.equal(
    fetchedUrls.some((u) => u.endsWith('/hme/reserve')),
    false
  );
});

test('right-click keeps the filled address when clipboard access is unavailable', async () => {
  require.extensions['.css'] = () => undefined;
  global.HTMLInputElement = class {
    dispatchEvent() {}
  };
  global.document = {
    addEventListener: (name, fn) =>
      fn({ target: global.document.activeElement }),
    querySelectorAll: () => [],
    activeElement: new global.HTMLInputElement(),
  };
  global.document.activeElement.type = 'email';
  global.MutationObserver = class {
    observe() {}
  };
  await require('../src/pages/Content/script.ts').default();
  const write = listeners.onMessage.at(-1);
  const accepted = await write({
    type: MessageType.ActiveInputElementWrite,
    data: { text: 'new@icloud.com', copyToClipboard: true },
  });
  assert.equal(accepted, true);
  assert.equal(global.document.activeElement.value, 'new@icloud.com');
  global.document.activeElement = {};
  assert.equal(
    await write({
      type: MessageType.ActiveInputElementWrite,
      data: { text: 'loading' },
    }),
    false
  );
});

test('an offline update leaves the saved right-click action usable after recovery', async () => {
  icloud = 'offline';
  await Promise.all(
    listeners.onInstalled.map((fn) => fn({ reason: 'update' }))
  );
  assert.equal(
    fetchedUrls.filter((url) => url.endsWith('/validate')).length,
    1
  );
  assert.equal(menu.enabled, true);
  icloud = 'ok';
  await listeners.onContextMenuClicked[0]({ menuItemId: menu.id }, { id: 7 });
  assert.equal(sentToTabs.at(-1).message.data.text, 'new@icloud.com');
});

test('timeouts, throttling and server errors do not expire the session', async () => {
  const client = new ICloudClient(SETUP_URL);
  for (icloud of [408, 429, 503]) {
    assert.equal(await client.checkAuthentication(), undefined);
    await assert.rejects(client.validateSession(), { status: icloud });
  }
});

test('right-click skips frames and requires an explicit writable input reply', async () => {
  const click = listeners.onContextMenuClicked[0];
  await click({ menuItemId: CONTEXT_MENU_ITEM_ID, frameId: 1 }, { id: 7 });
  assert.equal(sentToTabs.length, 0);
  for (acceptsInput of [false, undefined]) {
    await click({ menuItemId: CONTEXT_MENU_ITEM_ID }, { id: 7 });
  }
  assert.equal(fetchedUrls.length, 0);
});

test('list errors preserve the reason returned by iCloud', async () => {
  const { PremiumMailSettings } = require('../src/iCloudClient.ts');
  const client = new ICloudClient(SETUP_URL, WEBSERVICES);
  client.request = async () => ({
    success: false,
    error: { errorMessage: 'List unavailable' },
  });
  await assert.rejects(
    new PremiumMailSettings(client).listHme(),
    /List unavailable/
  );
});

test('install and update do not open a guide tab or show notifications', async () => {
  const opened = [];
  const notified = [];
  fakeBrowser.tabs.create = async ({ url }) => opened.push(url);
  fakeBrowser.notifications.create = async (opts) => notified.push(opts);
  for (const reason of ['install', 'update']) {
    await Promise.all(listeners.onInstalled.map((fn) => fn({ reason })));
  }
  await responseListener('/accountLogin')({
    statusCode: 200,
    url: `${SETUP_URL}/accountLogin`,
  });
  assert.deepEqual(opened, []);
  assert.deepEqual(notified, []);
});

test('sign out reports connection and service failures but accepts an empty success', async () => {
  const client = new ICloudClient(SETUP_URL);
  icloud = 'offline';
  await assert.rejects(client.signOut(), /Failed to fetch/);
  icloud = 'ok';
  await assert.rejects(client.signOut(), { status: 404 });
  client.request = async () => ({
    success: false,
    error: { errorMessage: 'Still active' },
  });
  await assert.rejects(client.signOut(), /Still active/);
  client.request = async () => undefined;
  await client.signOut();
});

test('reservation uses the service refreshed during generation', async () => {
  storage.clientState.webservices = undefined;
  const sender = { tab: { id: 7 } };
  await onMessage(
    { type: MessageType.GenerateRequest, data: 'button-1' },
    sender
  );
  await onMessage(
    {
      type: MessageType.ReservationRequest,
      data: { hme: 'new@icloud.com', label: 'shop.com', elementId: 'button-1' },
    },
    sender
  );
  assert.ok(
    fetchedUrls.includes(
      `${WEBSERVICES.premiummailsettings.url}/v1/hme/reserve`
    )
  );
});

test('logout headers alone cannot clear the popup session before it reads the result', async () => {
  const logout = responseListener('/logout');
  await logout({
    statusCode: 200,
    initiator: fakeBrowser.runtime.getURL('').slice(0, -1),
  });
  await logout({
    statusCode: 200,
    originUrl: fakeBrowser.runtime.getURL('popup.html'),
  });
  assert.ok(storage.clientState);
  await logout({ statusCode: 200, initiator: 'https://www.icloud.com' });
  assert.equal(storage.clientState, undefined);
});

test('Forward To retries clear the old error and submit to the refreshed service', async (t) => {
  // Exercise the form handlers with local state and no browser or live account.
  require.extensions['.tsx'] = require.extensions['.ts'];
  const React = require('react');
  const hooks = require('../src/hooks.ts');
  t.mock.method(hooks, 'useBrowserStorageState', () => [
    { setupUrl: SETUP_URL },
    undefined,
    false,
  ]);
  const values = [];
  let cursor = 0;
  let effect;
  t.mock.method(React, 'useEffect', (fn) => {
    effect = fn;
  });
  t.mock.method(React, 'useState', (initial) => {
    const index = cursor++;
    if (!(index in values)) values[index] = initial;
    return [
      values[index],
      (next) => {
        values[index] = typeof next === 'function' ? next(values[index]) : next;
      },
    ];
  });
  const requests = [];
  let success = false;
  t.mock.method(global, 'fetch', async (url, options) => {
    requests.push({ url, options });
    if (url.endsWith('/validate'))
      return { ok: true, json: async () => ({ webservices: WEBSERVICES }) };
    if (url.endsWith('/hme/list'))
      return {
        ok: true,
        json: async () => ({
          success: true,
          result: {
            forwardToEmails: ['a@example.com', 'b@example.com'],
            selectedForwardTo: 'a@example.com',
          },
        }),
      };
    return { ok: true, json: async () => ({ success }) };
  });
  const Options = require('../src/pages/Options/Options.tsx').default;
  const section = Options().props.children.props.children.find(
    (child) => child.props.children[1].type.name === 'SelectFwdToForm'
  );
  const render = () => {
    cursor = 0;
    return section.props.children[1].type().props;
  };
  render();
  effect();
  await new Promise((resolve) => setImmediate(resolve));
  const radios = render().children[0].map((row) => row.props.children[0].props);
  assert.equal(radios[0].name, radios[1].name);
  radios[1].onChange();
  const event = { preventDefault() {} };
  await render().onSubmit(event);
  assert.ok(render().children.at(-1));
  success = true;
  await render().onSubmit(event);
  assert.equal(render().children.at(-1), undefined);
  assert.equal(
    requests.at(-1).url,
    `${WEBSERVICES.premiummailsettings.url}/v1/hme/updateForwardTo`
  );
  assert.equal(
    JSON.parse(requests.at(-1).options.body).forwardToEmail,
    'b@example.com'
  );
});
