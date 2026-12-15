/**
 * The buttons on the bot's own question, "Which kind of work is this?" (NM-3886): one per option.
 * A press is its sender's number, and nothing more: it is admitted as that answer (`BotIntake.press`)
 * and takes the path a typed number takes, with every check that path has.
 *
 * A button names the request its question was asked about and the option's number. So a button of
 * an earlier question in the same thread answers nothing once another question is open, and a
 * number outside the options answers nothing at all.
 */
import type { ActionRowBody } from '../discord/types.ts';
import { summaryName } from './replies.ts';

const WORK_ID = /^bbsteer:work:(\d{1,20}):([1-9]\d?)$/;
/** Discord shows at most five rows of five buttons. A question with more options keeps its typed number only. */
export const MAX_WORK_BUTTONS = 25;

/** What a pressed button's `custom_id` names, or null for anything that is not a question's button. */
export function decodeWorkButton(customId: string): { choice: string; option: number } | null {
  const m = WORK_ID.exec(customId);
  return m ? { choice: m[1]!, option: Number(m[2]) } : null;
}

/**
 * The rows of buttons for a question about request `choice`, or none when it has more options than
 * Discord shows. A label is the option's number and its work type's registry name, as a summary
 * shows one (`summaryName`): nothing anyone wrote, so it goes to every channel.
 */
export function workButtons(options: readonly string[], choice: string): ActionRowBody[] {
  if (options.length === 0 || options.length > MAX_WORK_BUTTONS || !/^\d{1,20}$/.test(choice)) return [];
  const buttons = options.map((work, i) => ({ type: 2 as const, style: 1 as const, label: `${i + 1}. ${summaryName(work)}`.slice(0, 80), custom_id: `bbsteer:work:${choice}:${i + 1}` }));
  const rows: ActionRowBody[] = [];
  for (let i = 0; i < buttons.length; i += 5) rows.push({ type: 1, components: buttons.slice(i, i + 5) });
  return rows;
}

/** The private lines a press on a question can get. Fixed text. */
export const CHOICE_NOTES = {
  notYours: 'Only the person who asked can answer this.',
  blocked: 'This cannot be answered from Discord right now.',
} as const;
