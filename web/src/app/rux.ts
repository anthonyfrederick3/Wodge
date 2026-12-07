// Astro UXDS web components, registered one by one.
//
// The library's loader would register every component and fetch each on first
// use. Importing only what the app shows keeps the first load to one request
// and leaves out the rest of the library.

import { defineCustomElement as button } from '@astrouxds/astro-web-components/components/rux-button.js';
import { defineCustomElement as checkbox } from '@astrouxds/astro-web-components/components/rux-checkbox.js';
import { defineCustomElement as dialog } from '@astrouxds/astro-web-components/components/rux-dialog.js';
import { defineCustomElement as statusBar } from '@astrouxds/astro-web-components/components/rux-global-status-bar.js';
import { defineCustomElement as icon } from '@astrouxds/astro-web-components/components/rux-icon.js';
import { defineCustomElement as input } from '@astrouxds/astro-web-components/components/rux-input.js';
import { defineCustomElement as progress } from '@astrouxds/astro-web-components/components/rux-progress.js';
import { defineCustomElement as segmented } from '@astrouxds/astro-web-components/components/rux-segmented-button.js';
import { defineCustomElement as status } from '@astrouxds/astro-web-components/components/rux-status.js';
import { defineCustomElement as tag } from '@astrouxds/astro-web-components/components/rux-tag.js';
import { defineCustomElement as toastStack } from '@astrouxds/astro-web-components/components/rux-toast-stack.js';
import { defineCustomElement as toast } from '@astrouxds/astro-web-components/components/rux-toast.js';

/** What the shell and the sign-in screens need. Each page adds its own. */
export function defineCore(): void {
  for (const define of [statusBar, button, icon, input, checkbox, dialog, progress, segmented, status, tag, toastStack, toast]) define();
}
