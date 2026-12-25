# Voice Tools

This opt-in React app exercises plugin API 1.7.0. It requests Chat navigation, dictation, reading a reply, temporary automatic reading and draft insertion. It has no chat history, raw microphone or provider credential grant.

For a local simulation, run `bun scripts/plugin-dev.ts dev examples/voice-tools`. Use **Dashboard actions → Mock receipts only** to try successful requests or **Deny** to check cancellation.

On an updated Open-bot instance, use the normal plugin review and local installation flow. Configure speech in Settings. Open **Apps → Voice Tools → Choose chat**, choose a test conversation in the dashboard and approve opening it beside the app. Select **Dictate**, review the speech recipient and allow the microphone. **Finish dictation** leaves text in the draft. Edit or discard it before sending. **Choose a reply** reads a completed message. The host also adds native commands to Chat for narrow screens. The reviewed provider may charge for audio or text.

Run the [browser scenario](../../scripts/verify-dashboard-actions.cjs) with fake devices before a live test. See the [author guide](../../docs/plugin-dashboard-actions.md) for permissions, restrictions and rollout.
