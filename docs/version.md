# Baton version

The version of this source tree. Keep it equal to `BATON_VERSION` in
`packages/core/src/version.ts` (a test checks). A running daemon compares its own version with
this file and warns the model it launches when they differ, which means the running build is
older or newer than the checkout.

1.0.0
