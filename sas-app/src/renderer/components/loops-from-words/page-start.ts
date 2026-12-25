/** Takes the place of src/renderer/page-start.ts in a page for trying the panel. */
import { withoutService } from '../../../shared/audio/loops-from-words/no-service';
import { PAID } from '../../../shared/audio/loops-from-words/paid';
import { keepApart } from './own-store';

if (!PAID) window.fetch = withoutService(window.fetch.bind(window), () => window.location.href);
keepApart(window);
