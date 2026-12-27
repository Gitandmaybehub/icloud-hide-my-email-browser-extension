/* eslint-env es2020 */
// Tests for the floating suggestion card content script. They load the real
// TypeScript source with lightweight DOM and extension stubs so nothing opens
// a real browser or contacts iCloud.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');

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
require.extensions['.css'] = () => undefined;

const sentMessages = [];
const runtimeMessageListeners = [];
let storage = {};

const fakeBrowser = {
  runtime: {
    sendMessage: async (message) => {
      sentMessages.push(message);
    },
    onMessage: {
      addListener: (fn) => runtimeMessageListeners.push(fn),
    },
  },
  storage: {
    local: {
      get: async (key) => ({ [key]: storage[key] }),
    },
  },
};

const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'webextension-polyfill') {
    return fakeBrowser;
  }
  return originalLoad.call(this, request, ...rest);
};

class FakeNode {
  constructor() {
    this.listeners = new Map();
    this.attributes = new Map();
    this.style = { cssText: '', display: '', top: '', left: '' };
    this.textContent = '';
    this.innerHTML = '';
    this.isConnected = false;
    this.offsetHeight = 48;
    this.offsetWidth = 260;
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }

  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }

  async fire(type, event = {}) {
    const handlers = Array.from(this.listeners.get(type) || []);
    for (const fn of handlers) {
      await fn(event);
    }
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this.attributes.get(name);
  }

  remove() {
    this.isConnected = false;
  }
}

class FakeInput extends FakeNode {
  constructor(type = 'email') {
    super();
    this.type = type;
    this.value = '';
    this.readOnly = false;
    this.disabled = false;
    this.dispatchedEvents = [];
  }

  getBoundingClientRect() {
    return { top: 100, bottom: 132, left: 40, width: 240, height: 32 };
  }

  dispatchEvent(ev) {
    this.dispatchedEvents.push(ev);
    return true;
  }
}

let createdHosts = [];
let attachedShadows = [];
let documentListeners = new Map();
let windowListeners = new Map();
let emailInputs = [];
let clipboardWriteImpl = async () => undefined;
let userActivationState = { isActive: true, hasBeenActive: true };

const setupDom = () => {
  createdHosts = [];
  attachedShadows = [];
  documentListeners = new Map();
  windowListeners = new Map();
  emailInputs = [];

  global.Element = FakeNode;
  global.HTMLInputElement = FakeInput;
  global.MutationObserver = class {
    observe() {}
  };
  global.requestAnimationFrame = (cb) => {
    cb();
    return 1;
  };
  global.cancelAnimationFrame = () => undefined;
  global.window = {
    location: { host: 'signup.example' },
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: (type, fn) => {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => {
      windowListeners.get(type)?.delete(fn);
    },
  };
  Object.defineProperty(global, 'navigator', {
    configurable: true,
    value: {
      get userActivation() {
        return userActivationState;
      },
      clipboard: {
        writeText: (text) => clipboardWriteImpl(text),
      },
    },
  });
  global.document = {
    body: new FakeNode(),
    activeElement: null,
    documentElement: {
      appendChild: (node) => {
        node.isConnected = true;
        return node;
      },
    },
    querySelectorAll: () => emailInputs,
    addEventListener: (type, fn) => {
      if (!documentListeners.has(type)) documentListeners.set(type, new Set());
      documentListeners.get(type).add(fn);
    },
    createElement: () => {
      const host = new FakeNode();
      host.shadowRoot = null;
      host.attachShadow = (init) => {
        const parts = {
          '.row': new FakeNode(),
          '.icon': new FakeNode(),
          '.main': new FakeNode(),
          '.close': new FakeNode(),
        };
        const shadow = {
          mode: init.mode,
          innerHTML: '',
          querySelector: (sel) => parts[sel],
          parts,
        };
        if (init.mode === 'open') {
          host.shadowRoot = shadow;
        }
        attachedShadows.push({ host, init, shadow });
        return shadow;
      };
      createdHosts.push(host);
      return host;
    },
  };
};

const srcDir = path.join(__dirname, '..', 'src');
const { MessageType } = require(path.join(srcDir, 'messages.ts'));
const contentMain = require(path.join(
  srcDir,
  'pages',
  'Content',
  'script.ts'
)).default;

beforeEach(() => {
  sentMessages.length = 0;
  runtimeMessageListeners.length = 0;
  storage = {};
  clipboardWriteImpl = async () => undefined;
  userActivationState = { isActive: true, hasBeenActive: true };
  setupDom();
});

test('floating suggestion card uses a closed shadow root', async () => {
  const input = new FakeInput('email');
  emailInputs = [input];

  await contentMain();

  assert.equal(attachedShadows.length, 1);
  assert.deepEqual(attachedShadows[0].init, { mode: 'closed' });
  assert.equal(createdHosts[0].shadowRoot, null);
});

test('untrusted synthetic focus, click, and ArrowDown cannot generate or reserve addresses', async () => {
  const input = new FakeInput('email');
  emailInputs = [input];
  // Simulate an autofocused field on load: must not trigger generation without user action.
  global.document.activeElement = input;

  await contentMain();
  assert.equal(sentMessages.length, 0);

  // Untrusted synthetic focus must not trigger GenerateRequest.
  await input.fire('focus', { isTrusted: false });
  assert.equal(sentMessages.length, 0);

  // Programmatic focus without user activation must not trigger GenerateRequest.
  userActivationState = { isActive: false, hasBeenActive: false };
  await input.fire('focus', { isTrusted: true });
  assert.equal(sentMessages.length, 0);

  // Trusted focus with user activation triggers GenerateRequest.
  userActivationState = { isActive: true, hasBeenActive: true };
  await input.fire('focus', { isTrusted: true });
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].type, MessageType.GenerateRequest);
  const elementId = sentMessages[0].data;

  // Deliver a generated address so the card is ready and visible.
  const onMessage = runtimeMessageListeners.at(-1);
  onMessage({
    type: MessageType.GenerateResponse,
    data: { hme: 'private@icloud.com', elementId },
  });

  const { shadow } = attachedShadows[0];
  assert.equal(shadow.parts['.main'].textContent, 'private@icloud.com');
  assert.equal(createdHosts[0].style.display, 'block');

  // Untrusted synthetic click on the suggestion row must not reserve.
  await shadow.parts['.row'].fire('click', { isTrusted: false });
  assert.equal(sentMessages.length, 1);

  // Untrusted synthetic ArrowDown must not reserve.
  let prevented = false;
  await input.fire('keydown', {
    key: 'ArrowDown',
    isTrusted: false,
    preventDefault: () => {
      prevented = true;
    },
  });
  assert.equal(prevented, false);
  assert.equal(sentMessages.length, 1);

  // Untrusted Escape must not dismiss the card.
  await input.fire('keydown', { key: 'Escape', isTrusted: false });
  assert.equal(createdHosts[0].style.display, 'block');

  // Trusted click on the suggestion row reserves the address.
  await shadow.parts['.row'].fire('click', { isTrusted: true });
  assert.equal(sentMessages.length, 2);
  assert.equal(sentMessages[1].type, MessageType.ReservationRequest);
  assert.deepEqual(sentMessages[1].data, {
    hme: 'private@icloud.com',
    label: 'signup.example',
    elementId,
  });

  // ReservationResponse fills the email input and cleans up the card.
  onMessage({
    type: MessageType.ReservationResponse,
    data: { hme: 'private@icloud.com', elementId },
  });
  assert.equal(input.value, 'private@icloud.com');
  assert.equal(createdHosts[0].isConnected, false);
});

test('trusted ArrowDown reserves and trusted Escape dismisses the floating card', async () => {
  const input = new FakeInput('email');
  emailInputs = [input];
  global.document.activeElement = input;

  await contentMain();

  // Trusted click into an already-focused (autofocused) input triggers one GenerateRequest.
  await input.fire('click', { isTrusted: true });
  await input.fire('click', { isTrusted: true });
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].type, MessageType.GenerateRequest);
  const elementId = sentMessages[0].data;

  const onMessage = runtimeMessageListeners.at(-1);
  onMessage({
    type: MessageType.GenerateResponse,
    data: { hme: 'alias@icloud.com', elementId },
  });
  assert.equal(createdHosts[0].style.display, 'block');

  // Trusted ArrowDown reserves the address directly without relying on synthetic row.click().
  let prevented = false;
  await input.fire('keydown', {
    key: 'ArrowDown',
    isTrusted: true,
    preventDefault: () => {
      prevented = true;
    },
  });
  assert.equal(prevented, true);
  assert.equal(sentMessages.length, 2);
  assert.equal(sentMessages[1].type, MessageType.ReservationRequest);
  assert.equal(sentMessages[1].data.hme, 'alias@icloud.com');

  // Re-open on a new blur + trusted focus cycle, then verify trusted Escape hides it.
  await input.fire('blur');
  await input.fire('focus', { isTrusted: true });
  onMessage({
    type: MessageType.GenerateResponse,
    data: { hme: 'second@icloud.com', elementId },
  });
  assert.equal(createdHosts[0].style.display, 'block');

  await input.fire('keydown', { key: 'Escape', isTrusted: true });
  assert.equal(createdHosts[0].style.display, 'none');
});

test('clipboard write rejection during ActiveInputElementWrite is caught cleanly', async () => {
  const input = new FakeInput('email');
  emailInputs = [input];
  global.document.activeElement = input;

  let unhandled = null;
  const onUnhandled = (err) => {
    unhandled = err;
  };
  process.on('unhandledRejection', onUnhandled);
  clipboardWriteImpl = () => Promise.reject(new Error('Clipboard denied'));

  try {
    await contentMain();
    for (const fn of documentListeners.get('contextmenu') || []) {
      fn({ target: input });
    }
    const onMessage = runtimeMessageListeners.at(-1);
    const accepted = await onMessage({
      type: MessageType.ActiveInputElementWrite,
      data: { text: 'copied@icloud.com', copyToClipboard: true },
    });
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(accepted, true);
    assert.equal(input.value, 'copied@icloud.com');
    assert.equal(unhandled, null);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});
