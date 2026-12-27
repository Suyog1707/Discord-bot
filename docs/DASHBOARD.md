# Dashboard

Overview, Servers, Player, Queue, Playlists, Favorites, Disliked, History,
Analytics, Settings.

**Disliked** (`/dashboard/dislikes`) lists the songs the signed-in listener has
rejected, from either surface (the 👎 button in the live player, `/dislike` in
Discord), with when and where each was rejected. A rejected song never returns
through autoplay; a skip is not a rejection, it only weights what gets suggested.

The list shows 50 rows at a time. Search and sort (newest, oldest, title, artist)
run on the server, over the whole list and not only the rows already loaded.
Removing one or several songs offers Undo, which puts the same rows back for two
minutes; without Redis the removal still works and there is no Undo. The list is
capped at 500 per listener; from 450 the header says so, because at the cap the
next 👎 in Discord fails instead of silently dropping the oldest row.
