/**
 * Test-only: render a React page or provider in vitest's node environment
 * (react-test-renderer, no DOM), on top of installFakeBrowser. Not imported by
 * app code.
 */
import {
  act,
  create,
  type ReactTestInstance,
  type ReactTestRenderer,
  type ReactTestRendererJSON,
} from 'react-test-renderer';
import type { ReactElement } from 'react';

import type { FakeBrowser } from './fakeBrowser';

// Tells React these renders run inside act(), so effects flush and no warnings print.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Listener = (event: unknown) => void;

/** Adds addEventListener / removeEventListener to the fake window; returns a way to fire an event. */
export function addWindowEvents(browser: FakeBrowser): (type: string, event: unknown) => void {
  const listeners = new Map<string, Set<Listener>>();
  const target = browser.window as unknown as Record<string, unknown>;
  target.addEventListener = (type: string, listener: Listener) => {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type)?.add(listener);
  };
  target.removeEventListener = (type: string, listener: Listener) => {
    listeners.get(type)?.delete(listener);
  };
  return (type, event) => {
    for (const listener of Array.from(listeners.get(type) ?? [])) listener(event);
  };
}

/** Every text in the rendered tree, joined by single spaces. */
export function textOf(node: ReactTestRendererJSON | ReactTestRendererJSON[] | string | null): string {
  if (node === null) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(textOf).filter(Boolean).join(' ');
  return (node.children ?? [])
    .map((child) => textOf(child))
    .filter(Boolean)
    .join(' ');
}

function instanceText(node: ReactTestInstance | string): string {
  if (typeof node === 'string') return node;
  return node.children.map(instanceText).filter(Boolean).join(' ');
}

export interface Rendered {
  renderer: ReactTestRenderer;
  text: () => string;
  /** Buttons by their text, for clicking. */
  button: (label: string) => ReactTestInstance;
  /** The labels of every button on screen. */
  buttons: () => string[];
}

/** Renders inside act() and lets pending promises (async effects) settle. */
export async function render(element: ReactElement): Promise<Rendered> {
  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    renderer = create(element);
  });
  await settle();
  const r = renderer as ReactTestRenderer;
  return {
    renderer: r,
    text: () => textOf(r.toJSON()),
    button: (label: string) => r.root.find((node) => node.type === 'button' && instanceText(node).includes(label)),
    buttons: () => r.root.findAll((node) => node.type === 'button').map((node) => instanceText(node).trim()),
  };
}

/** Flushes promise chains started by effects (a few turns), inside act(). */
export async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

export { act };
