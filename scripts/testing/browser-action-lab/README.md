# Browser action marker: local Windows proof (not product wiring)

This opt-in fixture verifies native input passthrough before considering an overlay
above the product's real WebContentsView. It uses the same native view type, not
the product session, and doesn't have Firefly tools, a model or a remote site.
Only two fixed controls exist. The marker moves between their actual viewport
rectangles; it never moves the system cursor. The host's physically separate
click-through window carries the decoration. Focus loss, moving/resizing the
window or minimizing interrupts the demonstration rather than leaving an overlay.
No credentials, typed characters, screenshots or page snapshots are saved.

1. With existing Python/Pillow, run `python scripts/testing/browser-action-lab/extract.py "<your licensed/private cursor folder>"` locally. Only `text.ani` and `link.ani` are decoded. Derived animation, hotspot records, temporary profile and boolean receipt stay under ignored `.firefly/browser-action-lab/`. Do not redistribute the cursor files or put them in a release.
2. Test placement without GUI: `node --test scripts/testing/browser-action-lab/geometry.test.cjs`.
3. With permission for a visible local window, use the checkout's existing Electron binary (no installer): `node_modules\\electron\\dist\\electron.exe scripts/testing/browser-action-lab/main.cjs --manual-lab`. Do not switch applications/move the window during this one test.
4. Click **开始演示**; when the cursor points to the input, press any letter, **without clicking the field**. Watch the marker move to the button and the fixed sample action complete. Use the system pointer to **click the little Firefly itself, over the green button**. The final message and fresh `receipt.json` report focus, applied action and the real human click separately.
5. A pass proves this fixture only. It does not grant a site permission or attest product integration. A blocked click, lost focus, unexpected overlay or unverified compositor behavior means the page-level marker must not ship; retain the existing toolbar.

## Product follow-up

The product uses the existing, authorized browser operation and publishes only
its action kind and lifecycle. A click/type geometry receipt is transient, comes
from the target already validated by the original action, and is displayed only
after success on the same visible document/owner. An action that navigates away,
has no visible measurable target, is rejected, or is cancelled does not yield a
position marker. Navigation/observation are shown by the existing host toolbar. Scroll clears the old
point before execution and shows only its returned movement, boundary, unscrollable
or unconfirmed state (no invented pointer);
the visual layer does not dispatch or delay actions. Human takeover, detachment,
stop, blur, navigation and run termination clear the marker.

The product decorator is an optional non-activating transparent Windows BaseWindow
with a fixed local WebContentsView. This deliberately is not a regular application
BrowserWindow or a screenshot substitute; packaged builds use original vector
glyphs and only an unpackaged local build can use the two ignored private trial
frames at the app root's `.firefly/browser-action-lab/media`. Test the *actual*
product with user-approved synthetic page/interaction; the original fixture
proved input transparency and focus only for its own BrowserWindow arrangement.
