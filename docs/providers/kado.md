# Kado: opt-in sponsored chat

Add your **managed** Kado API key in Settings → Keys. In an interactive chat, explicitly select the catalog model `kado`. Responses can contain sponsored offers; Kado may route to its overflow tier. FreeLLMAPI does not list overflow as a second model or promise a specific underlying LLM.

The automatic chain, sticky preferences and background probes do not opt you in. The dedicated chat route uses an opaque identifier scoped to the authenticated client profile (or to the local owner for the unified key). Assign a separate client profile to each end user; do not share the owner's unified API key with others. Responses are not replayed from the shared app cache.

See [Kado's usage tiers](https://kado.so/docs/usage-tiers) and [privacy policy](https://kado.so/legal/privacy). Adding a key does not bypass catalog availability.
