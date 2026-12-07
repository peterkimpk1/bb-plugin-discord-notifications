/**
 * What the Channels page's channel picker shows, from the bot's directory: the options, and the note
 * under them. Plain data, so the page and its tests read the same answer.
 */
import type { DirectoryView } from '../rpc.ts';

export interface PickerOption { value: string; label: string; group: string; detail: string }

/**
 * Whether the directory says what the bot can see now: only while the bot has a running session.
 * Off, connecting, waiting to reconnect or stopped (a rejected token, a refused intent, any fatal
 * close), what it kept is what an earlier session saw, and none of it is offered as current.
 */
export const current = (d: DirectoryView | null): d is DirectoryView => d?.state === 'ready';

/** Each text channel the bot can see now, grouped by server, labelled so no two look the same. */
export function pickerOptions(d: DirectoryView | null): PickerOption[] {
  if (!current(d)) return [];
  return d.guilds.flatMap(g => g.channels.map(c => ({
    value: c.id, label: c.label, group: g.name, detail: c.missing.length ? `Missing ${c.missing.join(', ')}` : 'Ready',
  })));
}

/**
 * The note the picker shows when it has no channel to offer, or null when it has some. `off`: no bot
 * token. `stopped`: Discord turned the bot away, or its connection ended for good. `not-online`: it
 * is connecting. `waiting`: Discord has listed servers it has not sent yet. `no-text-channels`: the
 * bot is in servers, none of which has a text channel. `no-server`: the bot is in none, so the
 * invite steps. Whether the bot is running is asked before anything it kept is read.
 */
export type PickerNote = 'error' | 'reading' | 'off' | 'stopped' | 'not-online' | 'waiting' | 'no-text-channels' | 'no-server' | null;
export function pickerNote(d: DirectoryView | null, error: string | null): PickerNote {
  if (error) return 'error';
  if (!d) return 'reading';
  if (d.state === 'off') return 'off';
  if (d.state === 'stopped') return 'stopped';
  if (!current(d)) return 'not-online';
  if (pickerOptions(d).length > 0) return null;
  if (d.waiting > 0) return 'waiting';
  return d.guilds.length > 0 ? 'no-text-channels' : 'no-server';
}
