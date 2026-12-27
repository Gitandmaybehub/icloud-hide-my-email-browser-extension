import {
  ActiveInputElementWriteData,
  GenerationResponseData,
  Message,
  MessageType,
  ReservationRequestData,
  ReservationResponseData,
} from '../../messages';
import { v4 as uuidv4 } from 'uuid';
import './index.css';
import browser from 'webextension-polyfill';
import { getBrowserStorageValue } from '../../storage';

const EMAIL_INPUT_QUERY_STRING =
  'input[type="email"], input[name="email"], input[id="email"]';

const LOADING_COPY = 'Making a private address...';

// Space between the email box and the suggestion card, in pixels.
const GAP = 6;

// The suggestion card lives in its own shadow root that is attached to
// <html>, outside the page's layout. This keeps it from ever pushing the
// page around or landing on top of the email box, and keeps page styles
// from leaking into it (and its styles from leaking into the page).
const CARD_CSS = `
:host { all: initial; }
.card {
  box-sizing: border-box;
  min-width: 240px;
  max-width: 360px;
  padding: 4px;
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.92);
  -webkit-backdrop-filter: saturate(180%) blur(20px);
  backdrop-filter: saturate(180%) blur(20px);
  border: 1px solid rgba(0, 0, 0, 0.1);
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.16), 0 1px 3px rgba(0, 0, 0, 0.08);
  font: 13px/1.35 -apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Helvetica Neue', Arial, sans-serif;
  color: #1d1d1f;
  animation: pop 120ms ease-out;
}
@keyframes pop {
  from { opacity: 0; transform: translateY(-4px); }
  to { opacity: 1; transform: none; }
}
.close {
  all: unset;
  display: grid;
  place-items: center;
  width: 20px;
  height: 20px;
  border-radius: 10px;
  cursor: pointer;
  flex: none;
  color: #6e6e73;
  font-size: 12px;
  line-height: 1;
}
.close:hover { background: rgba(0, 0, 0, 0.08); color: #1d1d1f; }
.row:hover:not([aria-disabled='true']) .close { color: rgba(255, 255, 255, 0.85); }
.row {
  all: unset;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 8px;
  border-radius: 8px;
  cursor: pointer;
}
.row:hover:not([aria-disabled='true']), .row:focus-visible { background: #0071e3; color: #fff; }
.row:hover:not([aria-disabled='true']) .sub, .row:focus-visible .sub { color: rgba(255, 255, 255, 0.85); }
.row[aria-disabled='true'] { cursor: default; }
.icon {
  flex: none;
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border-radius: 7px;
  background: linear-gradient(180deg, #3aa0ff, #0a6cf0);
  color: #fff;
}
.text { min-width: 0; flex: 1; }
.main {
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.sub { font-size: 11px; color: #6e6e73; }
.spin {
  width: 14px;
  height: 14px;
  border: 2px solid rgba(255, 255, 255, 0.45);
  border-top-color: #fff;
  border-radius: 50%;
  animation: spin 700ms linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }
@media (prefers-color-scheme: dark) {
  .card {
    background: rgba(40, 40, 42, 0.92);
    border-color: rgba(255, 255, 255, 0.12);
    color: #f5f5f7;
    box-shadow: 0 8px 28px rgba(0, 0, 0, 0.5);
  }
  .close, .sub { color: #a1a1a6; }
  .close:hover { background: rgba(255, 255, 255, 0.1); color: #f5f5f7; }
}
@media (prefers-reduced-motion: reduce) {
  .card { animation: none; }
}
`;

const ENVELOPE_SVG =
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/></svg>';

type CardState =
  | { kind: 'loading' }
  | { kind: 'ready'; hme: string }
  | { kind: 'error'; message: string };

type Suggestion = {
  id: string;
  host: HTMLDivElement;
  state: CardState;
  setState: (state: CardState) => void;
  show: () => void;
  showIfFocused: () => void;
  hide: () => void;
  destroy: () => void;
};

type AutofillableInputElement = {
  inputElement: HTMLInputElement;
  suggestion?: Suggestion;
};

// Looks up a suggestion card by the id the background script sends back.
const suggestionsById = new Map<string, Suggestion>();

const makeSuggestion = (inputElement: HTMLInputElement): Suggestion => {
  const id = uuidv4();
  const host = document.createElement('div');
  host.setAttribute('data-hide-my-email', id);
  host.style.cssText =
    'position:fixed;top:0;left:0;z-index:2147483647;display:none;margin:0;padding:0;border:0;';
  // Closed, so the page cannot inspect the shadow root, read generated
  // addresses, or restyle the card.
  const shadow = host.attachShadow({ mode: 'closed' });
  shadow.innerHTML = `<style>${CARD_CSS}</style>
    <div class="card" role="dialog" aria-label="Hide My Email">
      <div class="row" role="button" tabindex="-1">
        <div class="icon"></div>
        <div class="text"><div class="main"></div><div class="sub">Hide My Email</div></div>
        <button class="close" type="button" aria-label="Close" title="Close">&#x2715;</button>
      </div>
    </div>`;

  const row = shadow.querySelector<HTMLDivElement>('.row')!;
  const icon = shadow.querySelector<HTMLDivElement>('.icon')!;
  const main = shadow.querySelector<HTMLDivElement>('.main')!;
  const closeBtn = shadow.querySelector<HTMLButtonElement>('.close')!;

  let visible = false;
  // When the user closes the card or starts typing, keep it away until
  // the next time they click into the email box.
  let dismissed = false;
  let frame = 0;

  const position = () => {
    frame = 0;
    if (!visible) return;
    const rect = inputElement.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      host.style.display = 'none';
      return;
    }
    host.style.display = 'block';
    const card = host.offsetHeight;
    const cardWidth = host.offsetWidth;
    const below = rect.bottom + GAP;
    const fitsBelow = below + card <= window.innerHeight;
    const fitsAbove = rect.top - GAP - card >= 0;
    const top = fitsBelow || !fitsAbove ? below : rect.top - GAP - card;
    const left = Math.max(
      8,
      Math.min(rect.left, window.innerWidth - cardWidth - 8)
    );
    host.style.top = `${Math.round(top)}px`;
    host.style.left = `${Math.round(left)}px`;
  };

  const schedulePosition = () => {
    if (!frame) frame = requestAnimationFrame(position);
  };

  const render = (state: CardState) => {
    if (state.kind === 'loading') {
      icon.innerHTML = '<div class="spin"></div>';
      main.textContent = LOADING_COPY;
      row.setAttribute('aria-disabled', 'true');
    } else if (state.kind === 'ready') {
      icon.innerHTML = ENVELOPE_SVG;
      main.textContent = state.hme;
      row.setAttribute('aria-disabled', 'false');
    } else {
      icon.innerHTML = ENVELOPE_SVG;
      main.textContent = state.message;
      row.setAttribute('aria-disabled', 'true');
    }
    if (visible) schedulePosition();
  };

  let requested = false;

  const suggestion: Suggestion = {
    id,
    host,
    state: { kind: 'loading' },
    setState: (state) => {
      suggestion.state = state;
      render(state);
    },
    show: () => {
      if (dismissed || inputElement.value.trim() !== '') return;
      if (!host.isConnected) document.documentElement.appendChild(host);
      visible = true;
      position();
      window.addEventListener('scroll', schedulePosition, true);
      window.addEventListener('resize', schedulePosition);
    },
    showIfFocused: () => {
      if (document.activeElement === inputElement) suggestion.show();
    },
    hide: () => {
      visible = false;
      if (frame && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frame);
      }
      frame = 0;
      host.style.display = 'none';
      window.removeEventListener('scroll', schedulePosition, true);
      window.removeEventListener('resize', schedulePosition);
    },
    destroy: () => {
      suggestion.hide();
      host.remove();
      suggestionsById.delete(id);
      inputElement.removeEventListener('focus', onFocus);
      inputElement.removeEventListener('click', onInputClick);
      inputElement.removeEventListener('blur', onBlur);
      inputElement.removeEventListener('input', onInput);
      inputElement.removeEventListener('keydown', onKeydown);
    },
  };

  // Keep focus in the email box when the card is clicked, so the
  // box's blur handler does not close the card mid-click.
  host.addEventListener('mousedown', (ev) => {
    if (ev.isTrusted) ev.preventDefault();
  });

  closeBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (!ev.isTrusted) return;
    dismissed = true;
    suggestion.hide();
  });

  // Reserves the address in iCloud. Only call this for a real click or key
  // press (ev.isTrusted), so a page's own script can never trigger it.
  const reserve = async () => {
    if (suggestion.state.kind !== 'ready') return;
    const hme = suggestion.state.hme;
    suggestion.setState({ kind: 'loading' });
    await browser.runtime.sendMessage({
      type: MessageType.ReservationRequest,
      data: { hme, label: window.location.host, elementId: id },
    } as Message<ReservationRequestData>);
  };

  row.addEventListener('click', (ev) => {
    if (!ev.isTrusted) return;
    reserve();
  });

  const requestGenerate = async () => {
    requested = true;
    dismissed = false;
    // Stay quiet until there is an address to offer: no loading or
    // signed-out card on every email box.
    suggestion.hide();
    suggestion.setState({ kind: 'loading' });
    if (inputElement.value.trim() !== '') return;
    await browser.runtime.sendMessage({
      type: MessageType.GenerateRequest,
      data: id,
    });
  };

  const onFocus = async (ev: FocusEvent) => {
    if (!ev.isTrusted) return;
    if (
      typeof navigator !== 'undefined' &&
      navigator.userActivation &&
      !navigator.userActivation.isActive
    ) {
      return;
    }
    await requestGenerate();
  };

  // Support autofocused email fields once the user actually clicks into them.
  const onInputClick = async (ev: MouseEvent) => {
    if (!ev.isTrusted) return;
    if (document.activeElement !== inputElement || requested) return;
    await requestGenerate();
  };

  const onBlur = () => {
    requested = false;
    suggestion.hide();
  };

  // The person is typing their own address: get out of the way.
  const onInput = (ev: Event) => {
    if (!ev.isTrusted) return;
    if (inputElement.value.trim() !== '') {
      dismissed = true;
      suggestion.hide();
    }
  };

  const onKeydown = (ev: KeyboardEvent) => {
    if (!ev.isTrusted) return;
    if (ev.key === 'Escape' && visible) {
      dismissed = true;
      suggestion.hide();
    } else if (
      ev.key === 'ArrowDown' &&
      visible &&
      suggestion.state.kind === 'ready'
    ) {
      ev.preventDefault();
      reserve();
    }
  };

  inputElement.addEventListener('focus', onFocus);
  inputElement.addEventListener('click', onInputClick);
  inputElement.addEventListener('blur', onBlur);
  inputElement.addEventListener('input', onInput);
  inputElement.addEventListener('keydown', onKeydown);

  render(suggestion.state);
  suggestionsById.set(id, suggestion);

  return suggestion;
};

const fillInput = (inputElement: HTMLInputElement, value: string): void => {
  inputElement.value = value;
  inputElement.dispatchEvent(new Event('input', { bubbles: true }));
  inputElement.dispatchEvent(new Event('change', { bubbles: true }));
};

export default async function main(): Promise<void> {
  const emailInputElements = document.querySelectorAll<HTMLInputElement>(
    EMAIL_INPUT_QUERY_STRING
  );

  const options = await getBrowserStorageValue('iCloudHmeOptions');

  const makeAutofillableInputElement = (
    inputElement: HTMLInputElement
  ): AutofillableInputElement => ({
    inputElement,
    suggestion:
      options?.autofill.button === false
        ? undefined
        : makeSuggestion(inputElement),
  });

  const autofillableInputElements = Array.from(emailInputElements).map(
    makeAutofillableInputElement
  );

  const removeAutofillable = (item: AutofillableInputElement): void => {
    item.suggestion?.destroy();
    item.suggestion = undefined;
  };

  const matchingInputs = (node: Element) => {
    const inputs = Array.from(
      node.querySelectorAll<HTMLInputElement>(EMAIL_INPUT_QUERY_STRING)
    );
    if (
      node instanceof HTMLInputElement &&
      node.matches(EMAIL_INPUT_QUERY_STRING)
    )
      inputs.push(node);
    return inputs;
  };

  const mutationCallback: MutationCallback = (mutations) => {
    mutations.forEach((mutation) => {
      mutation.addedNodes.forEach((node) => {
        if (!(node instanceof Element)) {
          return;
        }

        const addedElements = matchingInputs(node);
        addedElements.forEach((el) => {
          const elementExists = autofillableInputElements.some(
            (item) => el === item.inputElement
          );
          if (!elementExists) {
            autofillableInputElements.push(makeAutofillableInputElement(el));
          }
        });
      });

      mutation.removedNodes.forEach((node) => {
        if (!(node instanceof Element)) {
          return;
        }

        const removedElements = matchingInputs(node);
        removedElements.forEach((el) => {
          if (el.isConnected) return;
          const foundIndex = autofillableInputElements.findIndex(
            (item) => el === item.inputElement
          );
          if (foundIndex !== -1) {
            const [removed] = autofillableInputElements.splice(foundIndex, 1);
            removeAutofillable(removed);
          }
        });
      });
    });
  };

  const observer = new MutationObserver(mutationCallback);
  observer.observe(document.body, {
    childList: true,
    attributes: false,
    subtree: true,
  });

  let contextTarget: EventTarget | null = null;
  document.addEventListener(
    'contextmenu',
    (event) => {
      contextTarget = event.target;
    },
    true
  );

  browser.runtime.onMessage.addListener((uncastedMessage: unknown) => {
    const message = uncastedMessage as Message<unknown>;

    switch (message.type) {
      case MessageType.Autofill:
        autofillableInputElements.forEach((item) => {
          fillInput(item.inputElement, message.data as string);
          removeAutofillable(item);
        });
        break;
      case MessageType.GenerateResponse:
        {
          const { hme, elementId, error } =
            message.data as GenerationResponseData;

          const suggestion = suggestionsById.get(elementId);
          if (!suggestion) {
            break;
          }

          if (error || !hme) {
            // Signed out or iCloud had a problem: say nothing on the page.
            suggestion.hide();
            break;
          }

          suggestion.setState({ kind: 'ready', hme });
          suggestion.showIfFocused();
        }
        break;
      case MessageType.ReservationResponse:
        {
          const { hme, error, elementId } =
            message.data as ReservationResponseData;

          const suggestion = suggestionsById.get(elementId);
          if (!suggestion) {
            break;
          }

          if (error) {
            suggestion.setState({ kind: 'error', message: error });
            break;
          }

          if (!hme) {
            break;
          }

          const found = autofillableInputElements.find(
            (ael) => ael.suggestion?.id === elementId
          );
          if (!found) {
            break;
          }

          fillInput(found.inputElement, hme);
          removeAutofillable(found);
        }
        break;
      case MessageType.ActiveInputElementWrite: {
        const { activeElement } = document;
        if (
          !(activeElement instanceof HTMLInputElement) ||
          activeElement !== contextTarget ||
          activeElement.readOnly ||
          activeElement.disabled ||
          !['email', 'text', 'search', 'url', 'tel', 'password'].includes(
            activeElement.type
          )
        ) {
          return Promise.resolve(false);
        }

        const {
          data: { text, copyToClipboard },
        } = message as Message<ActiveInputElementWriteData>;
        if (copyToClipboard !== undefined) contextTarget = null;
        fillInput(activeElement, text);
        if (copyToClipboard) {
          try {
            Promise.resolve(navigator.clipboard?.writeText(text)).catch(
              console.debug
            );
          } catch (e) {
            console.debug(e);
          }
        }

        const found = autofillableInputElements.find(
          (ael) => ael.inputElement === activeElement
        );
        if (found) {
          removeAutofillable(found);
        }
        return Promise.resolve(
          activeElement.value === text &&
            document.activeElement === activeElement
        );
      }
      default:
        break;
    }

    return undefined;
  });
}
