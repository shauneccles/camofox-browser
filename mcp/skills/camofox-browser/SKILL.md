---
name: camofox-browser
description: Drive a real anti-detection Firefox (Camoufox) through the camofox_* tools. Use when a page blocks bots or plain fetches return a challenge, an empty body or a login wall, when a site needs clicks, typing or a signed-in session, or when you need a page's live state, a screenshot or structured data from it.
---

# Browsing with camofox

## The loop

1. `camofox_create_tab` with the URL. Keep the `tabId` it returns.
2. `camofox_snapshot` the tab. It returns the accessibility tree with element refs (`e1`, `e2`, ...) and a screenshot. When it says `hasMore=true`, call it again with `offset: nextOffset` for the rest.
3. Act on refs from the latest snapshot: `camofox_click`, `camofox_type` (with `pressEnter` to submit), `camofox_select`, `camofox_press`.
4. Snapshot again after anything that changes the page. Refs reset on navigation, so a ref from an older snapshot can point at the wrong element or none.
5. `camofox_close_tab` when the task is done. A tab with a running evaluate closes as soon as that script finishes.

Use one tab per task and close it; `camofox_list_tabs` shows what is still open.

## Choosing the tool

- **Reading:** `camofox_snapshot` for content and refs, `camofox_links` and `camofox_images` for lists, `camofox_table_rows` for large tables (table ids come from the snapshot), and `camofox_extract` for data matching a JSON Schema.
- **Clicking safely:** pass `expected_role` or `expected_accessible_name` to `camofox_click` so it refuses if the page moved. For canvases and custom widgets, snapshot with `annotateScreenshot: true` and click `coordinates` from the annotations.
- **Searching:** `camofox_navigate` with a `macro` such as `@google_search` and a `query`.
- **Slow pages:** `camofox_wait` waits for the network to go idle, and `dismissConsent: true` clears a cookie banner.
- **Page state and app APIs:** `camofox_evaluate` runs an expression in the page's own JavaScript world (`world: "isolated"` keeps it hidden from page scripts). The default deadline is 30 s. A `timeoutMs` over 30000 (up to 900000) runs the script as a server job, so long work does not hold a request open, and the tab is kept on timeout. Your host may hand that call back as a background task: let it finish on its tab. While it runs, `camofox_close_tab` waits for the script (the reply says `closing: "after_evaluate"`) and the navigation tools answer `tab_busy`; `force: true` on either ends the script. To stop a script, cancel its task. A click that follows a link still ends it, so avoid driving that tab until the result is in.
- **Files:** a URL that is a file (audio, an archive, an attachment) does not open as a page. `camofox_create_tab` and `camofox_navigate` answer `download: true`, the page stays where it was (blank in a new tab), and the browser keeps the file. To read its bytes, `camofox_evaluate` a `fetch()` of the URL from a page on the same site.
- **Screenshots:** every snapshot carries one; `camofox_screenshot` takes one on its own.

## Sessions and sign-in

Each MCP server process has its own camofox profile (`userId`), so its cookies and storage are separate from other hosts' profiles. `sessionKey` groups tabs within that profile. Pass another `userId` only when the server lists it in `CAMOFOX_MCP_USER_IDS`.

When a person has to act in the browser (sign in, pass a CAPTCHA, approve a prompt), open the tab on that page with `camofox_create_tab`, then call `camofox_sign_in` with its `tabId`. It keeps the profile's tabs alive and that tab, with any popup it opens, on top for `minutes` (default 30), even when other agents open tabs in the same profile. Give the person the reply's `viewer` address, where they see and drive the window; without `viewer` the server has not said where its display is, so ask. Don't poll the tab while they work. When they say they are done, call `camofox_sign_in` with `done: true`, snapshot, and carry on in the same tab. `camofox_activate` only switches tabs within the browser and shows nobody anything.

To reuse a signed-in session, `camofox_import_cookies` loads a Netscape `cookies.txt` from the server's cookies directory. It needs `CAMOFOX_API_KEY` on the REST server. `camofox_export_storage_state` saves the session's cookies and storage, and `camofox_import_local_storage` seeds localStorage for an origin.
