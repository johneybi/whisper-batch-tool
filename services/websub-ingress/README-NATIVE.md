# WebSub callback receiver

For optional automatic YouTube capture, the Rust engine exposes a callback-only loopback listener that can receive signed events into the shared local database even when the desktop is closed. The public ingress exposes the callback routes only.

On Windows, `run-native.ps1` supervises the Rust receiver and an installed ngrok client using the account's configured HTTPS dev domain and DPAPI-protected token. The script accepts the existing local ingress settings format. `-Check` inspects the prerequisites. `-Stop` requests shutdown of the owned receiver and tunnel. The desktop manages subscriptions and capture execution when running.
