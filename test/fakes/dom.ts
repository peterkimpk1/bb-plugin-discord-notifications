/**
 * Just enough DOM for react-dom to mount the plugin's pages in a test, click their buttons and read
 * their text, so a page's behaviour is tested through the real component without a browser or a DOM
 * package. Pages are `.tsx`; `tsx` lets Node load them, compiled with the TypeScript the repo
 * already type-checks with. Nodes keep children, attributes and listeners; events capture and bubble
 * through the tree; a disabled control takes no clicks, as in a browser.
 */
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import ts from 'typescript';

registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith('.tsx')) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
      fileName: url,
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    return { format: 'module', source: outputText, shortCircuit: true };
  },
});

const HTML = 'http://www.w3.org/1999/xhtml';
type Listener = { fn: (e: FakeEvent) => void; capture: boolean };

export class FakeEvent {
  readonly type: string;
  readonly bubbles: boolean;
  readonly cancelable: boolean;
  readonly timeStamp = Date.now();
  readonly isTrusted = true;
  target: FakeNode | null = null;
  currentTarget: FakeNode | null = null;
  defaultPrevented = false;
  stopped = false;
  constructor(type: string, init: { bubbles?: boolean; cancelable?: boolean; key?: string } = {}) {
    this.type = type;
    this.bubbles = init.bubbles ?? false;
    this.cancelable = init.cancelable ?? false;
    Object.assign(this, init);
  }
  preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
  stopPropagation() { this.stopped = true; }
  stopImmediatePropagation() { this.stopped = true; }
}

class FakeNode {
  childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  private listeners = new Map<string, Listener[]>();
  nodeType: number;
  readonly nodeName: string;
  ownerDocument: FakeDocument | null;
  constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument | null) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
  }
  get firstChild(): FakeNode | null { return this.childNodes[0] ?? null; }
  get lastChild(): FakeNode | null { return this.childNodes.at(-1) ?? null; }
  get parentElement(): FakeNode | null { return this.parentNode?.nodeType === 1 ? this.parentNode : null; }
  get nextSibling(): FakeNode | null { const s = this.parentNode?.childNodes; return s ? s[s.indexOf(this) + 1] ?? null : null; }
  get previousSibling(): FakeNode | null { const s = this.parentNode?.childNodes; return s ? s[s.indexOf(this) - 1] ?? null : null; }
  appendChild<T extends FakeNode>(child: T): T { return this.insertBefore(child, null); }
  insertBefore<T extends FakeNode>(child: T, before: FakeNode | null): T {
    child.parentNode?.removeChild(child);
    const at = before ? this.childNodes.indexOf(before) : -1;
    this.childNodes.splice(at < 0 ? this.childNodes.length : at, 0, child);
    child.parentNode = this;
    return child;
  }
  removeChild<T extends FakeNode>(child: T): T {
    this.childNodes = this.childNodes.filter(c => c !== child);
    child.parentNode = null;
    return child;
  }
  contains(node: FakeNode | null): boolean {
    for (let n = node; n; n = n.parentNode) if (n === this) return true;
    return false;
  }
  get textContent(): string { return this.childNodes.map(c => c.textContent).join(''); }
  set textContent(text: string) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (text) this.appendChild(this.ownerDocument!.createTextNode(text));
  }
  addEventListener(type: string, fn: Listener['fn'], options?: boolean | { capture?: boolean }) {
    const capture = typeof options === 'boolean' ? options : !!options?.capture;
    const list = this.listeners.get(type) ?? [];
    if (!list.some(l => l.fn === fn && l.capture === capture)) list.push({ fn, capture });
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: Listener['fn'], options?: boolean | { capture?: boolean }) {
    const capture = typeof options === 'boolean' ? options : !!options?.capture;
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter(l => l.fn !== fn || l.capture !== capture));
  }
  dispatchEvent(event: FakeEvent): boolean {
    event.target = this;
    const path: FakeNode[] = [];
    for (let n: FakeNode | null = this; n; n = n.parentNode) path.push(n);
    const fire = (node: FakeNode, capture: boolean | null) => {
      event.currentTarget = node;
      for (const l of [...(node.listeners.get(event.type) ?? [])]) if (capture === null || l.capture === capture) l.fn(event);
    };
    for (const node of [...path].reverse().slice(0, -1)) { if (event.stopped) break; fire(node, true); }
    if (!event.stopped) fire(this, null);
    if (event.bubbles) for (const node of path.slice(1)) { if (event.stopped) break; fire(node, false); }
    return !event.defaultPrevented;
  }
}

class FakeText extends FakeNode {
  nodeValue: string;
  constructor(nodeValue: string, doc: FakeDocument, nodeType = 3) {
    super(nodeType, nodeType === 3 ? '#text' : '#comment', doc);
    this.nodeValue = nodeValue;
  }
  get data() { return this.nodeValue; }
  override get textContent() { return this.nodeValue; }
  override set textContent(text: string) { this.nodeValue = text; }
}

export class FakeElement extends FakeNode {
  readonly tagName: string;
  readonly localName: string;
  readonly namespaceURI: string;
  private attrs = new Map<string, string>();
  readonly style: Record<string, unknown> = { setProperty() {}, removeProperty() {} };
  scrollLeft = 0;
  scrollTop = 0;
  constructor(name: string, namespaceURI: string, doc: FakeDocument) {
    super(1, namespaceURI === HTML ? name.toUpperCase() : name, doc);
    this.namespaceURI = namespaceURI;
    this.tagName = this.nodeName;
    this.localName = name;
  }
  setAttribute(name: string, value: unknown) { this.attrs.set(name.toLowerCase(), String(value)); }
  getAttribute(name: string) { return this.attrs.get(name.toLowerCase()) ?? null; }
  hasAttribute(name: string) { return this.attrs.has(name.toLowerCase()); }
  removeAttribute(name: string) { this.attrs.delete(name.toLowerCase()); }
  setAttributeNS(_ns: string, name: string, value: unknown) { this.setAttribute(name, value); }
  removeAttributeNS(_ns: string, name: string) { this.removeAttribute(name); }
  focus() { this.ownerDocument!.activeElement = this; }
  blur() { if (this.ownerDocument!.activeElement === this) this.ownerDocument!.activeElement = this.ownerDocument!.body; }
  click() { if (!this.hasAttribute('disabled')) this.dispatchEvent(new FakeEvent('click', { bubbles: true, cancelable: true })); }
  /** There is no layout here, so nothing scrolls. A test that needs a list to scroll gives it rows (`listbox-keyboard.test.ts`). */
  scrollIntoView(_options?: unknown) {}
  /** Only `[attribute]` selectors, the one shape the page's dialogs ask for. */
  querySelector(selector: string): FakeElement | null {
    const m = /^\[([\w-]+)\]$/.exec(selector);
    if (!m) throw new Error(`The fake DOM takes only [attribute] selectors, not ${selector}`);
    return this.findAll(e => e.hasAttribute(m[1]!))[0] ?? null;
  }
  /** Every element under this one that passes the test, in document order. */
  findAll(test: (e: FakeElement) => boolean): FakeElement[] {
    return this.childNodes.flatMap(c => c instanceof FakeElement ? [...(test(c) ? [c] : []), ...c.findAll(test)] : []);
  }
}

class FakeDocument extends FakeNode {
  readonly documentElement: FakeElement;
  readonly body: FakeElement;
  activeElement: FakeElement | null = null;
  defaultView: unknown = null;
  constructor() {
    super(9, '#document', null);
    this.documentElement = this.appendChild(this.createElement('html'));
    this.body = this.documentElement.appendChild(this.createElement('body'));
    this.activeElement = this.body;
  }
  createElement(name: string) { return new FakeElement(name, HTML, this); }
  createElementNS(ns: string, name: string) { return new FakeElement(name, ns, this); }
  createTextNode(text: string) { return new FakeText(text, this); }
  createComment(text: string) { return new FakeText(text, this, 8); }
}

/** Installs the fake document as the global one, and tells React its updates run inside `act`. */
export function installDom() {
  const document = new FakeDocument();
  const g = globalThis as Record<string, unknown>;
  Object.assign(g, { window: globalThis, document, IS_REACT_ACT_ENVIRONMENT: true, HTMLIFrameElement: class {} });
  document.defaultView = globalThis;
  return document;
}
