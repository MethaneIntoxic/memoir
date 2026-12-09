// Preloaded into every app test run (scripts/run-tests.mjs passes it with --import).
//
// Node settles Blob reads and crypto.subtle.digest() in a different turn than a browser does, and an
// IndexedDB transaction only stays usable through microtasks. This makes both settle in a later task, so
// test code that awaits them inside a transaction fails here as it would on a device (see
// src/test-support/fake-navigator.ts, installBrowserLikeAsync). To run with Node's own timing, set
// MEMOIR_NODE_ASYNC=1, or wrap one test body in withNodeAsync().
import { installBrowserLikeAsync } from '../src/test-support/fake-navigator.ts'

if (!process.env.MEMOIR_NODE_ASYNC) installBrowserLikeAsync()
