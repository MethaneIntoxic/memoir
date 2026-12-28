# Looking back, trips and adding many days

## A trip

A trip is one name written on each of its days (`trip` on the memoir, one line, at most as long as a person's name). There is no list of trips kept
anywhere: the trips are whatever names the days carry, so a trip can't be out of step with the library, and it goes into backups and `.memoir` files
with its days. Case doesn't matter when names are compared; the newest day decides how it is written.

- "New trip" and "Change trip" (`TripDialog.tsx`) choose a first and last day and leave out any day by its tick box. A day that is on another trip starts
  unticked, and so does one that was left out of this trip before.
- "End trip" takes the name off. The days stay.
- A sealed day never shows its trip and is not counted. When a trip is renamed its sealed days follow; nothing else changes them (`tripUpdates`).
- An older Memoir that doesn't know the field drops it when it saves that memoir.
- The trip is not in the poster, images, video, web page or slideshow of a single day.

## The pages

`collection.ts` picks the days, counts and names for `#/trip/…`, `#/person/…`, `#/place/…` and `#/year/…`. They are worked out from the library each
time, never stored. An address whose name fits no day says "There are no days here."

The slideshow (`collectionSlides`) shows every photo of a trip, a person or a place; a year, or anything with more than 60 photos, shows one photo
for each day, thinned evenly if there are still too many. The first photo of a day carries its date and title. It has no closing card and makes no video.
The book is the Month book's renderer with another title (`BookSpec`). It is the person's own copy, so it keeps names.

## Add many days

`catch-up.ts` reads the day and time from each photo's first bytes and groups by day. Shots within 20 seconds of each other count as one moment, and
one is taken from it; then at most ten, spread from the first moment to the last. The person can swap any of them.

- Each day becomes a memoir with photos and no story, as "Write it myself" makes (docs/16). No model is used, so it needs no connection or allowance.
- Photos are made smaller one at a time, and days are saved five at a time. Stopping, or running out of room, keeps the days already saved; the rest stay
  on the screen. A photo that can't be opened is left out and counted in the message.
- "Delete all" while days are being added stops it: no day is written after it. The photos not added stay on the screen.
- The photos wait in memory (`useCatchUp`, held by the app), so other screens can be opened meanwhile. A reload loses what was not added; nothing that
  was in the library is touched, and the same photos can be chosen again.
- The same file chosen twice is taken once.
