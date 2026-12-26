#!/usr/bin/env python3
"""Generate the Rust provider catalog from the TypeScript registry.

The Rust core must not invent provider data. Every entry emitted here is read
from `server/src/providers/index.ts` and the class hierarchy in that directory,
so the catalog is a faithful copy of what the existing engine registers rather
than a guess.

Run from the repository root:

    python3 scripts/gen_provider_catalog.py > rust-core/src/providers/catalog_data.rs

The output is checked in. Regenerate it when the TypeScript registry changes;
`cargo test` fails if the two drift apart, which is the point.
"""
import re
import sys
import pathlib
from collections import defaultdict

ROOT = pathlib.Path(__file__).resolve().parent.parent
PROVIDERS = ROOT / "server" / "src" / "providers"


def class_hierarchy():
    """Map every provider class to the class it extends, across all files."""
    extends = {}
    files = {}
    cls_to_stem = {}
    for path in sorted(PROVIDERS.glob("*.ts")):
        if path.name in ("base.ts", "index.ts", "openai-compat.ts"):
            continue
        text = path.read_text()
        files[path.stem] = text
        for m in re.finditer(r"export class (\w+) extends (\w+)", text):
            extends[m.group(1)] = m.group(2)
            cls_to_stem[m.group(1)] = path.stem
    return extends, files, cls_to_stem


def root_base(cls, extends):
    """Walk up to the topmost base class, guarding against cycles."""
    seen = set()
    cur = cls
    while cur in extends and cur not in seen:
        seen.add(cur)
        cur = extends[cur]
    return cur


# Rust enum variants. PROTOCOL_BY_ROOT and EXPLICIT_PROTOCOL produce these
# names verbatim, so they must match `Protocol` in protocol.rs exactly.
PROTOCOL_VARIANTS = {
    "OpenAiChatCompletions", "AnthropicMessages", "CohereChat", "GoogleGenerateContent",
    "WorkersAi", "ModelScope", "AIHorde", "HFSpaces", "Apify", "Puter", "Pinecone",
    "Jamai", "Vision", "Media", "Speech", "Search", "DecisionOnly", "Unknown",
}

# Protocol classification, keyed by the topmost base class or an explicit class.
PROTOCOL_BY_ROOT = {
    "OpenAICompatProvider": "OpenAiChatCompletions",
    "SearchOnlyProvider": "Search",
    "NativeSpeechProvider": "Speech",
    "BaseProvider": "Unknown",
}

# Classes whose root is BaseProvider but which are known to speak a specific
# protocol. Verified by reading the file; anything unlisted stays Unknown rather
# than being guessed at.
EXPLICIT_PROTOCOL = {
    "GoogleProvider": "GoogleGenerateContent",
    "CohereProvider": "CohereChat",
    "ApifyProvider": "Apify",
    "PuterProvider": "Puter",
    "PineconeProvider": "Pinecone",
    "MoondreamProvider": "Vision",
    "RoboflowProvider": "Vision",
    "CloudflareProvider": "WorkersAi",
    "ModelScopeProvider": "ModelScope",
    "AIHordeProvider": "AIHorde",
    "HFSpacesProvider": "HFSpaces",
    "GonkaBrokerProvider": "OpenAiChatCompletions",
    "KeylessDecisionProvider": "DecisionOnly",
    "SpecialistProvider": "Media",
    "SpeechifyProvider": "Speech",
    "SpeechFlowProvider": "Speech",
    "SttAiProvider": "Speech",
    "RimeProvider": "Speech",
    "VarosityProvider": "Speech",
    "FreeTtsProvider": "Speech",
    "JamaiProvider": "Jamai",
    "SailProvider": "OpenAiChatCompletions",
    "AclideProvider": "OpenAiChatCompletions",
    "LlmtrProvider": "OpenAiChatCompletions",
    "KiosAPIProvider": "OpenAiChatCompletions",
    "GizmoProvider": "OpenAiChatCompletions",
    "FreeAiProvider": "OpenAiChatCompletions",
    "MeldportProvider": "Media",
}


def strip_quotes(v):
    v = v.strip()
    if len(v) >= 2 and v[0] in "'\"`" and v[-1] == v[0]:
        return v[1:-1]
    return v


def parse_options(body):
    """Parse the object literal passed to a provider constructor."""
    opts = {}
    for m in re.finditer(r"^(\s+)(\w+):\s*(.+?),?\s*$", body, re.M):
        key, val = m.group(2), m.group(3).rstrip(",")
        opts[key] = val
    return opts


def parse_openai_compat_entries():
    """Every `register(new OpenAICompatProvider({ ... }))` in the registry."""
    src = (PROVIDERS / "index.ts").read_text()
    out = []
    for m in re.finditer(r"register\(new OpenAICompatProvider\(\{(.*?)\}\)\);", src, re.S):
        body = m.group(1)
        rec = parse_options(body)
        entry = {
            "platform": strip_quotes(rec.get("platform", "")),
            "name": strip_quotes(rec.get("name", "")),
            "base_url": strip_quotes(rec.get("baseUrl", "")),
            "timeout_ms": None,
            "keyless": "keyless" in rec and "true" in rec["keyless"],
            "force_single_tool_call": "forceSingleToolCall" in rec
            and "true" in rec["forceSingleToolCall"],
            "validate_url": None,
            "extra_headers": [],
        }
        if "timeoutMs" in rec:
            try:
                entry["timeout_ms"] = int(rec["timeoutMs"].replace("_", ""))
            except ValueError:
                entry["timeout_ms"] = None
        if "validateUrl" in rec:
            entry["validate_url"] = strip_quotes(rec["validateUrl"])
        hm = re.search(r"extraHeaders:\s*\{(.*?)\}", body, re.S)
        if hm:
            for hm2 in re.finditer(r"['\"]([^'\"]+)['\"]\s*:\s*['\"]([^'\"]*)['\"]", hm.group(1)):
                entry["extra_headers"].append((hm2.group(1), hm2.group(2)))
        out.append(entry)
    return out


def parse_other_registrations():
    """Every registration that is not a bare OpenAICompatProvider."""
    src = (PROVIDERS / "index.ts").read_text()
    out = []
    for m in re.finditer(r"register\(new (\w+)\(", src):
        cls = m.group(1)
        if cls == "OpenAICompatProvider":
            continue
        # Grab the argument list that follows, up to the matching close paren.
        start = m.end()
        depth = 1
        i = start
        while i < len(src) and depth:
            if src[i] == "(":
                depth += 1
            elif src[i] == ")":
                depth -= 1
            i += 1
        out.append({"class": cls, "args": src[start : i - 1]})
    return out


def platform_of(args, cls, files, cls_to_stem):
    """The provider's platform id.

    Most non-OpenAI registrations pass no arguments and hardcode the platform in
    the class, so fall back to reading `readonly platform` out of the file.
    """
    m = re.search(r"platform:\s*['\"]([^'\"]+)['\"]", args)
    if m:
        return m.group(1)

    # register(new DailyGateway('meganova')) -> the bare string is the platform.
    m = re.match(r"^\s*['\"]([a-z0-9][a-z0-9_-]{1,40})['\"]", args)
    if m:
        return m.group(1)
    text = files.get(cls_to_stem.get(cls, ""), "")

    # Subclasses that pass their platform to super() rather than declaring it:
    #   class CartesiaProvider extends NativeSpeechProvider {
    #     constructor() { super('cartesia', 'Cartesia'); }
    #   }
    # The search is scoped to the class body, because one file can declare
    # several such subclasses and a file-wide match would assign all of them the
    # first one's id.
    m = re.search(
        rf"export class {re.escape(cls)}\b(.*?)(?=\nexport class |\Z)", text, re.S
    )
    if m:
        m2 = re.search(r"super\(\s*['\"]([a-z0-9][a-z0-9_-]{1,40})['\"]", m.group(1))
        if m2:
            return m2.group(1)

    m = re.search(r"readonly platform(?::\s*Platform)?\s*=\s*['\"]([^'\"]+)['\"]", text)
    if m:
        return m.group(1)
    m = re.search(r"readonly platform\s*=\s*['\"]([^'\"]+)['\"]", text)
    if m:
        return m.group(1)
    return None



# The search adapter that serves each platform. A search engine is migrated
# only when a real adapter implements its wire format; the map below is the
# generator's claim, and `every_search_platform_claimed_migrated_has_an_adapter`
# in catalog.rs verifies it by instantiating each adapter and asking which
# platform it serves. Keep the two in step.
SEARCH_ADAPTERS = {
    "tavily": "TavilyShapedAdapter",
    "linkup": "TavilyShapedAdapter",
    "keenable": "TavilyShapedAdapter",
    "outcrawl": "TavilyShapedAdapter",
    "custom": "TavilyShapedAdapter",
    "brave": "BraveAdapter",
    "exa": "ExaAdapter",
    "firecrawl": "FirecrawlAdapter",
    "serpapi": "SerpApiAdapter",
    "serpsearch": "SerpSearchAdapter",
    "tinyfish": "TinyFishAdapter",
    "parallel": "ParallelAdapter",
}


# The speech adapter that serves each platform. Same rule as SEARCH_ADAPTERS:
# a speech provider is migrated only when a real adapter implements its wire
# format. The other six Speech instances are registry entries for providers whose
# generation lives elsewhere (local FreeTTS, or a media service), so they stay
# NotMigrated until an adapter exists.
SPEECH_ADAPTERS = {
    "cartesia": "CartesiaAdapter",
    "typecast": "TypecastAdapter",
}


CHAT_OVERRIDES = (
    "chatCompletion",
    "chatCompletionInternal",
    "streamChatCompletion",
    "streamChatCompletionInternal",
    "validateKey",
    "fetchQuota",
    "fetchModelCatalog",
)


def name_of(args, cls, files, cls_to_stem):
    """The display name: the explicit name, else a second positional string,
    else the class name with the Provider suffix removed."""
    m = re.search(r"name:\s*['\"]([^'\"]+)['\"]", args)
    if m:
        return m.group(1)
    # register(new KeylessDecisionProvider('halx', 'HAL-X')) -> 'HAL-X'.
    m = re.match(r"^\s*['\"][^'\"]+['\"]\s*,\s*['\"]([^'\"]+)['\"]", args)
    if m:
        return m.group(1)
    return cls.replace("Provider", "")


def overrides_chat(cls, files, cls_to_stem):
    """Whether a subclass replaces part of the shared chat path.

    A subclass that overrides `chatCompletion` or `streamChatCompletion` is not
    served by the shared adapter, so it cannot inherit that adapter's migration
    status.
    """
    text = files.get(cls_to_stem.get(cls, ""), "")
    if not text:
        return []
    return [
        name
        for name in CHAT_OVERRIDES
        if re.search(rf"^\s*(?:override\s+)?(?:async\s+)?(?:private\s+)?{name}\s*[\(*]", text, re.M)
    ]


def base_url_of(cls, files, cls_to_stem):
    """The provider's base URL, from the class file if it declares one."""
    text = files.get(cls_to_stem.get(cls, ""), "")
    # `const API_BASE = 'https://...'`, `TAVILY_BASE_URL = '...'`, or a
    # `private readonly baseUrl = '...'` field.
    for pat in (
        r"(?:const|private readonly)\s+\w*(?:BASE_URL|API_BASE|baseUrl)\w*\s*=\s*['\"](https://[^'\"]+)['\"]",
        r"override get apiBaseUrl\(\):\s*string\s*\{\s*return\s+['\"](https://[^'\"]+)['\"]",
        r"return\s+\w+\.baseUrl\s*;",
    ):
        m = re.search(pat, text)
        if m and m.groups():
            return m.group(1)
    m = re.search(r"['\"](https://[a-z0-9.\-]+/[^'\"]*)['\"]", text)
    return m.group(1) if m else ""


def rust_str(s):
    return '"' + s.replace("\\", "\\\\").replace('"', '\\"') + '"'


def main():
    extends, files, cls_to_stem = class_hierarchy()
    entries = parse_openai_compat_entries()
    others = parse_other_registrations()

    lines = []
    lines.append("// Generated by scripts/gen_provider_catalog.py -- do not edit by hand.")
    lines.append("//")
    lines.append("// Every entry is read from server/src/providers/index.ts and the class")
    lines.append("// hierarchy beside it. Regenerate with:")
    lines.append("//")
    lines.append("//     python3 scripts/gen_provider_catalog.py > rust-core/src/providers/catalog_data.rs")
    lines.append("")
    lines.append("use super::protocol::Protocol;")
    lines.append("use super::spec::{AuthStyle, MigrationStatus, ProviderSpec};")
    lines.append("")
    lines.append("/// Providers registered directly as `new OpenAICompatProvider({...})`.")
    lines.append("pub static OPENAI_COMPAT_SPECS: &[ProviderSpec] = &[")
    for e in entries:
        headers = ", ".join(
            f"({rust_str(k)}, {rust_str(v)})" for k, v in e["extra_headers"]
        )
        lines.append("    ProviderSpec {")
        lines.append(f"        id: {rust_str(e['platform'])},")
        lines.append(f"        name: {rust_str(e['name'])},")
        lines.append(f"        base_url: {rust_str(e['base_url'])},")
        lines.append("        protocol: Protocol::OpenAiChatCompletions,")
        auth = "AuthStyle::Keyless" if e["keyless"] else "AuthStyle::Bearer"
        lines.append(f"        auth: {auth},")
        lines.append("        capabilities: Protocol::OpenAiChatCompletions.capabilities(),")
        lines.append(f"        timeout_ms: {e['timeout_ms'] or 60_000},")
        lines.append(f"        extra_headers: &[{headers}],")
        vu = rust_str(e["validate_url"]) if e["validate_url"] else "None"
        if e["validate_url"]:
            vu = f"Some({rust_str(e['validate_url'])})"
        lines.append(f"        validate_url: {vu},")
        lines.append(f"        keyless: {str(e['keyless']).lower()},")
        lines.append(
            f"        force_single_tool_call: {str(e['force_single_tool_call']).lower()},"
        )
        lines.append("        // The adapter speaks the protocol and is unit-tested, but no")
        lines.append("        // live call has been made: that needs a real credential.")
        lines.append("        migration_status: MigrationStatus::MigratedWithLimitations,")
        lines.append("    },")
    lines.append("];")
    lines.append("")

    # Everything else, classified by walking the class hierarchy.
    grouped = defaultdict(list)
    for reg in others:
        cls = reg["class"]
        root = root_base(cls, extends)
        proto = EXPLICIT_PROTOCOL.get(cls) or PROTOCOL_BY_ROOT.get(root, "Unknown")
        assert proto in PROTOCOL_VARIANTS, f"{cls} maps to unknown protocol {proto}"
        grouped[proto].append((cls, reg["args"], platform_of(reg["args"], cls, files, cls_to_stem) or cls, root))

    lines.append("/// Providers registered through their own class rather than the shared")
    lines.append("/// OpenAI-compatible adapter. Protocol is derived from the class hierarchy")
    lines.append("/// in server/src/providers, not assumed.")
    lines.append("pub static OTHER_SPECS: &[ProviderSpec] = &[")
    for proto in sorted(grouped):
        lines.append(f"    // --- {proto} ---")
        for cls, args, platform, root in sorted(grouped[proto]):
            overridden = overrides_chat(cls, files, cls_to_stem)
            adapter = SEARCH_ADAPTERS.get(platform) or SPEECH_ADAPTERS.get(platform)
            if proto in ("Search", "Speech"):
                # Migrated means a real adapter implements this provider's wire
                # format, verified against the adapter source by a catalog test.
                status = (
                    "MigrationStatus::MigratedWithLimitations"
                    if adapter
                    else "MigrationStatus::NotMigrated"
                )
            elif proto != "OpenAiChatCompletions":
                status = "MigrationStatus::NotMigrated"
            elif overridden:
                # Extends the shared adapter but replaces part of the chat path.
                status = "MigrationStatus::PartiallyMigrated"
            else:
                status = "MigrationStatus::MigratedWithLimitations"
            lines.append("    ProviderSpec {")
            lines.append(f"        id: {rust_str(platform)},")
            lines.append(f"        name: {rust_str(name_of(args, cls, files, cls_to_stem))},")
            lines.append(f"        base_url: {rust_str(base_url_of(cls, files, cls_to_stem))},")
            lines.append(f"        protocol: Protocol::{proto},")
            lines.append("        auth: AuthStyle::Bearer,")
            # Derived, not copied. The generator used to carry its own table
            # of capability expressions and it drifted from
            # Protocol::capabilities, which is exactly the bug this prevents:
            # the catalog cannot claim more than its protocol provides.
            lines.append(
                f"        capabilities: Protocol::{proto}.capabilities(),"
            )
            lines.append("        timeout_ms: 60_000,")
            lines.append("        extra_headers: &[],")
            lines.append("        validate_url: None,")
            lines.append("        keyless: false,")
            lines.append("        force_single_tool_call: false,")
            if proto in ("Search", "Speech"):
                if adapter:
                    lines.append(f"        // Served by {adapter}; unit-tested against recorded")
                    lines.append("        // response shapes, never called live.")
                else:
                    lines.append(f"        // No adapter implements this {proto.lower()} provider's wire format yet.")
            if overridden and proto == "OpenAiChatCompletions":
                lines.append(f"        // Overrides {', '.join(overridden)}; the shared adapter does not")
                lines.append("        // cover these, so this provider is only partially migrated.")
            lines.append(f"        migration_status: {status},")
            lines.append("    },")
    lines.append("];")
    lines.append("")

    sys.stdout.write("\n".join(lines))

    # Summary to stderr so it does not pollute the generated file.
    counts = {p: len(v) for p, v in grouped.items()}
    sys.stderr.write(f"OpenAI-compatible registrations: {len(entries)}\n")
    for p, n in sorted(counts.items()):
        sys.stderr.write(f"  {p:28} {n}\n")
    sys.stderr.write(f"other registrations: {len(others)}\n")
    sys.stderr.write(f"total instances: {len(entries) + len(others)}\n")


main()
