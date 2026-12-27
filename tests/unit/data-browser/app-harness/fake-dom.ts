/**
 * The little of a browser that React and the data browser's `App` need
 * to mount without one: elements that hold children and attributes, and
 * window events. Nothing is laid out or drawn.
 */

type Listener = (event: any) => void;

class FakeEventTarget {
    private readonly listeners = new Map<string, Set<Listener>>();

    addEventListener(type: string, listener: Listener): void {
        const my_set = this.listeners.get(type) ?? new Set();
        my_set.add(listener);
        this.listeners.set(type, my_set);
    }

    removeEventListener(type: string, listener: Listener): void {
        this.listeners.get(type)?.delete(listener);
    }

    dispatch(type: string, event: any): void {
        for (const my_listener of [...(this.listeners.get(type) ?? [])]) {
            my_listener(event);
        }
    }
}

class FakeNode extends FakeEventTarget {
    childNodes: FakeNode[] = [];
    parentNode: FakeNode | null = null;
    nodeValue = '';

    constructor(
        readonly nodeType: number,
        readonly ownerDocument: FakeNode | null
    ) {
        super();
    }

    get firstChild(): FakeNode | null {
        return this.childNodes[0] ?? null;
    }

    get lastChild(): FakeNode | null {
        return this.childNodes[this.childNodes.length - 1] ?? null;
    }

    get nextSibling(): FakeNode | null {
        const the_siblings = this.parentNode?.childNodes ?? [];
        return the_siblings[the_siblings.indexOf(this) + 1] ?? null;
    }

    appendChild(child: FakeNode): FakeNode {
        return this.insertBefore(child, null);
    }

    insertBefore(child: FakeNode, before: FakeNode | null): FakeNode {
        child.parentNode?.removeChild(child);
        const my_at = before
            ? this.childNodes.indexOf(before)
            : this.childNodes.length;
        this.childNodes.splice(my_at, 0, child);
        child.parentNode = this;
        return child;
    }

    removeChild(child: FakeNode): FakeNode {
        this.childNodes.splice(this.childNodes.indexOf(child), 1);
        child.parentNode = null;
        return child;
    }

    contains(): boolean {
        return true;
    }

    getRootNode(): FakeNode | null {
        return this.ownerDocument;
    }

    get textContent(): string {
        return this.nodeType === 3
            ? this.nodeValue
            : this.childNodes.map(my_child => my_child.textContent).join('');
    }

    set textContent(text: string) {
        this.childNodes = [];
        if (text !== '') {
            const my_text = new FakeNode(3, this.ownerDocument);
            my_text.nodeValue = text;
            this.appendChild(my_text);
        }
    }
}

export class FakeElement extends FakeNode {
    readonly namespaceURI = 'http://www.w3.org/1999/xhtml';
    readonly tagName: string;
    readonly nodeName: string;
    readonly attributes_by_name: Record<string, string> = {};
    readonly style: Record<string, unknown> = {
        setProperty(): void { /* not laid out */ },
    };
    clientWidth = 1200;
    clientHeight = 800;
    offsetWidth = 100;
    offsetHeight = 20;
    scrollWidth = 100;

    constructor(tag: string, owner: FakeNode) {
        super(1, owner);
        this.tagName = this.nodeName = tag.toUpperCase();
    }

    get children(): FakeNode[] {
        return this.childNodes.filter(my_child => my_child.nodeType === 1);
    }

    setAttribute(name: string, value: string): void {
        this.attributes_by_name[name] = value;
    }

    removeAttribute(name: string): void {
        delete this.attributes_by_name[name];
    }

    getBoundingClientRect() {
        return {
            left: 0, top: 0, width: 1200, height: 800,
            right: 1200, bottom: 800,
        };
    }

    focus(): void { /* the document has no focus */ }
    blur(): void { /* the document has no focus */ }

    closest(): FakeElement {
        return this;
    }
}

export interface FakeDom {
    create_root_element(): FakeElement;
    /** Every element under `root`, in document order. */
    elements(root: FakeNode): FakeElement[];
    dispatch_window(type: string, event: any): void;
    dispatch_document(type: string, event: any): void;
    uninstall(): void;
}

/** Put the fake browser's globals in place until `uninstall`. */
export function install_fake_dom(): FakeDom {
    const my_window = new FakeEventTarget();
    const my_document: any = new FakeNode(9, null);
    my_document.createElement = (tag: string) =>
        new FakeElement(tag, my_document);
    my_document.createElementNS = (_: string, tag: string) =>
        new FakeElement(tag, my_document);
    my_document.createTextNode = (text: string) => {
        const my_text = new FakeNode(3, my_document);
        my_text.nodeValue = text;
        return my_text;
    };
    my_document.documentElement = new FakeElement('html', my_document);
    my_document.body = new FakeElement('body', my_document);
    my_document.activeElement = my_document.body;
    my_document.defaultView = globalThis;

    class Observer {
        observe(): void { /* nothing changes */ }
        disconnect(): void { /* nothing to stop */ }
    }
    const the_globals: Record<string, unknown> = {
        window: globalThis,
        document: my_document,
        Node: FakeNode,
        Element: FakeElement,
        HTMLElement: FakeElement,
        HTMLIFrameElement: class {},
        MutationObserver: Observer,
        ResizeObserver: Observer,
        addEventListener: my_window.addEventListener.bind(my_window),
        removeEventListener: my_window.removeEventListener.bind(my_window),
        getComputedStyle: () => ({ getPropertyValue: () => '' }),
        getSelection: () => null,
        requestAnimationFrame: (callback: () => void) =>
            setTimeout(callback, 0),
        cancelAnimationFrame: clearTimeout,
    };
    const the_saved = Object.keys(the_globals).map(my_name => ({
        name: my_name,
        descriptor: Object.getOwnPropertyDescriptor(globalThis, my_name),
    }));
    for (const [my_name, my_value] of Object.entries(the_globals)) {
        Object.defineProperty(globalThis, my_name, {
            value: my_value, configurable: true, writable: true,
        });
    }

    const elements = (root: FakeNode): FakeElement[] =>
        root.childNodes.flatMap(my_child => [
            ...(my_child instanceof FakeElement ? [my_child] : []),
            ...elements(my_child),
        ]);
    return {
        create_root_element: () => new FakeElement('div', my_document),
        elements,
        dispatch_window: (type, event) => my_window.dispatch(type, event),
        dispatch_document: (type, event) => my_document.dispatch(type, event),
        uninstall: () => {
            for (const { name, descriptor } of the_saved) {
                if (descriptor) {
                    Object.defineProperty(globalThis, name, descriptor);
                } else {
                    delete (globalThis as Record<string, unknown>)[name];
                }
            }
        },
    };
}
