import { type TemplateResult, html, nothing } from 'lit-html';
import { passphraseStrength } from '../lib/session';

export function passphraseMeter(passphrase: string): TemplateResult | typeof nothing {
  if (!passphrase) return nothing;
  const { score, hint } = passphraseStrength(passphrase);
  return html`<div>
    <div class="meter" data-score=${score} aria-hidden="true"><i></i><i></i><i></i><i></i></div>
    <p class="small muted" style="margin-top:.375rem">${hint}</p>
  </div>`;
}
