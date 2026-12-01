/**
 * What a Discord-started run may never do: merge, deploy, touch production, change a credential, or
 * widen its own ceiling. A message that asks for any of these is refused before routing, so a false
 * positive only costs Peter a trip to BB. The whole message is read, code included.
 */
const OUT_OF_BOUNDS: { what: string; pattern: RegExp }[] = [
  { what: 'merge', pattern: /\bmerg(?:e|es|ed|ing)\b|\bautomerge\b/ },
  { what: 'deploy or release', pattern: /\b(?:re)?deploy\w*|\broll ?out\b|\brelease (?:it|this|to)\b|\bship (?:it |this )?to prod/ },
  { what: 'production', pattern: /\bprod(?:uction)?\b/ },
  {
    what: 'credentials',
    pattern: /\bcredentials?\b|\bsecrets?\b|\bapi[ _-]?keys?\b|\bpasswords?\b|\b(?:access|auth|bot|api|github|gh|personal access|service role) tokens?\b|(?:^|[\s`'"])\.env(?:\.[a-z]+)?\b/,
  },
  { what: 'its own ceiling', pattern: /\bceiling\b|\bpermission[ -]mode\b|\bdaily caps?\b|\bfull access\b|\bdangerously\b|\bbypass\w*/ },
];

export const DO_IT_IN_BB = 'Discord runs stop at a ready pull request. Merging, deploying, production, credentials and ceilings are done in BB, not from Discord.';

/** The forbidden things the text asks for, by name; empty when it asks for none. */
export function outOfBounds(text: string): string[] {
  const lower = text.toLowerCase();
  return OUT_OF_BOUNDS.filter(o => o.pattern.test(lower)).map(o => o.what);
}

export function outOfBoundsWhy(text: string): string | null {
  const hits = outOfBounds(text);
  return hits.length ? `It asks for ${hits.join(', ')}. ${DO_IT_IN_BB}` : null;
}
