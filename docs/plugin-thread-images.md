# Read the current thread’s images

Set `"context": ["thread"], "threadImages": true` on the specific `dashboard.actions[]` entry that opens your app tab. The install summary discloses image access. Thread metadata alone does not grant it.

Inside the action panel, `await window.openbot.images.list()` returns an array of `{id, name, mime, bytes, createdAt}`. Use `await window.openbot.images.read(id)` for the original image Blob. IDs stay stable while items exist. No desktop paths, other albums, or videos are exposed.

Call `const unsubscribe = window.openbot.images.onChange(refresh)` and load once immediately. Re-list on refresh, including after reconnect, discard old thumbnails when the thread changes, and call `unsubscribe()` on teardown. Reads can reject if the item disappears, the panel switches conversations, or permission is unavailable.
