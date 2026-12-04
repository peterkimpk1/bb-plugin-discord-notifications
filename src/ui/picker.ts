/**
 * What the Channels page's channel picker shows, from the bot's directory: the options, and the note
 * under them. Plain data, so the page and its tests read the same answer.
 */
import type { DirectoryView } from '../rpc.ts';

export interface PickerOption { value: string; label: string; group: string; detail: string }

/** Each text channel the bot can see, grouped by server, labelled so no two look the same. */
export function pickerOptions(d: DirectoryView | null): PickerOption[] {
  return (d?.guilds ?? []).flatMap(g => g.channels.map(c => ({
    value: c.id, label: c.label, group: g.name, detail: c.missing.length ? `Missing ${c.missing.join(', ')}` : 'Ready',
  })));
}

/**
 * The note the picker shows when it has no channel to offer, or null when it has some. `waiting`:
 * Discord has listed servers it has not sent yet. `no-text-channels`: the bot is in servers, none of
 * which has a text channel. `no-server`: the bot is in none, so the invite steps.
 */
export type PickerNote = 'error' | 'reading' | 'off' | 'not-online' | 'waiting' | 'no-text-channels' | 'no-server' | null;
export function pickerNote(d: DirectoryView | null, error: string | null): PickerNote {
  if (error) return 'error';
  if (!d) return 'reading';
  if (pickerOptions(d).length > 0) return null;
  if (d.state === 'off') return 'off';
  if (d.state !== 'ready') return 'not-online';
  if (d.waiting > 0) return 'waiting';
  return d.guilds.length > 0 ? 'no-text-channels' : 'no-server';
}
