<?php

/*
|--------------------------------------------------------------------------
| Live classes
|--------------------------------------------------------------------------
|
| Settings for the Cloudflare Worker that runs live-class rooms
| (microservices/live-class). Unlike chat there is no fallback: video cannot be
| served from shared hosting, so with these unset a school that has the feature
| sees the screen but is told live classes are not configured.
|
| LIVE_CLASS_TENANT must match a key in the Worker's LIVE_TENANTS secret, and
| LIVE_CLASS_WORKER_SECRET must match that entry's secret. Per-tenant secrets,
| so a compromised deployment cannot mint a token for another school's room.
|
*/

return [

    'tenant' => env('LIVE_CLASS_TENANT'),

    'worker' => [
        /** e.g. https://scholastic-live-class.<account>.workers.dev */
        'url' => env('LIVE_CLASS_WORKER_URL'),

        'secret' => env('LIVE_CLASS_WORKER_SECRET'),

        /*
         * Calls to the Worker happen only when a teacher ends a class (to read
         * the room's attendance and close it). Short, and a failure does not
         * stop the class from ending — the record is marked instead.
         */
        'timeout' => (float) env('LIVE_CLASS_WORKER_TIMEOUT', 5),
    ],

    /*
     * Lifetime of a join token, in seconds. It travels in the WebSocket URL and
     * authorizes the media calls for the length of a class, so it is sized to a
     * long period plus margin. Rejoining mints a fresh one.
     */
    'token_ttl' => (int) env('LIVE_CLASS_TOKEN_TTL', 3 * 3600),

];
