# SENEC App API User-Agent

The SENEC App API and its login always send the User-Agent of the SENEC app. The *User-Agent* mode in
the adapter settings does not apply to them; it controls the local device, SENEC.Connect and the local
OpenAPI.

## Why

Since mid-December 2026 the SENEC App API answers requests with a User-Agent that does not look like the
SENEC app with `401`, although the login itself succeeds and the token is valid. The built-in value is
the one the Android app sends:

```
SENEC.App/<version> (com.senecapp; build:<build>; Android SDK <sdk>; Model:<model>) okhttp/<version>
```

## When the App API answers 401 again

The adapter logs a warning once per start when a request fails with `401` although the token was just
issued. A newer app release may be required by then. Enter a current value under *App API User-Agent*
in the adapter settings; an empty field uses the built-in one. The field accepts printable ASCII only.

The value can be read from the request headers of the app, for example with a proxy that can inspect
the app's traffic on a test device.

## Limits

The User-Agent is the only thing known to be checked. If SENEC starts checking more (other headers,
the TLS fingerprint), the field is not enough and the adapter needs a code change.
