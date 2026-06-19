#!/usr/bin/env python3

import argparse
import hashlib
import json
import math
import os
import re
import struct
import zlib
from collections import defaultdict
from datetime import datetime, timezone


PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
TOKEN_PATTERN = re.compile(r"[a-z0-9_./%-]+")
NUMBER_PATTERN = re.compile(r"[-+]?\d+(?:,\d{3})*(?:\.\d+)?")


def read_json(path):
    with open(path, "r", encoding="utf-8") as handle:
        return json.load(handle)


def read_jsonl(path):
    records = []
    with open(path, "r", encoding="utf-8") as handle:
        for line in handle:
            line = line.strip()
            if not line:
                continue
            records.append(json.loads(line))
    return records


def write_json(path, value):
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(value, handle, indent=2)
        handle.write("\n")


def slugify(value, fallback="selector"):
    normalized = re.sub(r"[^a-z0-9]+", "-", str(value or "").strip().lower()).strip("-")
    return normalized or fallback


def normalize_text(value):
    return re.sub(r"\s+", " ", str(value or "")).strip()


def tokenize_text(value):
    return TOKEN_PATTERN.findall(normalize_text(value).lower())


def count_numbers(value):
    return len(NUMBER_PATTERN.findall(str(value or "")))


def parse_side(value):
    normalized = slugify(value, "")
    if normalized in {"long", "short"}:
        return normalized
    return ""


def compose_setup_label(setup_type, side):
    setup = slugify(str(setup_type or "").replace("_", "-"), "")
    if not setup:
        return ""
    if setup.endswith("-long") or setup.endswith("-short"):
        return setup
    side_slug = parse_side(side)
    return f"{setup}-{side_slug}" if side_slug else setup


def event_stage(event_type):
    normalized = slugify(event_type, "")
    if normalized == "breakout-candidate":
        return "candidate"
    if normalized == "order-intent":
        return "execution"
    if normalized == "risk-block":
        return "risk"
    if normalized == "intel-block":
        return "intel"
    if normalized == "signal-skip":
        return "skip"
    if normalized == "setup-review":
        return "review"
    if normalized in {"rejection-wick", "liquidation-cascade"}:
        return "pattern"
    return normalized


def extract_known_pattern(*values):
    rules = [
        (r"\bliquidation[\s-]*cascade\b", "liquidation-cascade"),
        (r"\brejection[\s-]*wick\b", "rejection-wick"),
        (r"\bfake[\s-]*breakout\b", "fake-breakout"),
        (r"\bbreakout[\s-]*long\b", "breakout-long"),
        (r"\bbreakout[\s-]*short\b", "breakout-short"),
        (r"\bfunding[\s-]*fade[\s-]*long\b", "funding-fade-long"),
        (r"\bfunding[\s-]*fade[\s-]*short\b", "funding-fade-short"),
        (r"\bosint[\s-]*momentum[\s-]*long\b", "osint-momentum-long"),
        (r"\bosint[\s-]*momentum[\s-]*short\b", "osint-momentum-short"),
        (r"\brisk[\s-]*block\b", "risk-block"),
        (r"\bintel[\s-]*block[\s-]*long\b", "intel-block-long"),
        (r"\bintel[\s-]*block[\s-]*short\b", "intel-block-short"),
        (r"\bintel[\s-]*block\b", "intel-block"),
        (r"\bsignal[\s-]*skip\b", "signal-skip"),
        (r"\bbreakout[\s-]*candidate\b", "breakout-candidate"),
        (r"\bsetup[\s-]*review\b", "setup-review"),
    ]
    for value in values:
        normalized = str(value or "").lower().replace("_", " ").replace("/", " ")
        normalized = re.sub(r"[^a-z0-9]+", " ", normalized).strip()
        if not normalized:
            continue
        for pattern, label in rules:
            if re.search(pattern, normalized):
                return label
    return None


def count_defined_values(values):
    return sum(1 for value in values if value not in (None, ""))


def build_feature_bundle():
    return {
        "numeric": {},
        "tokens": [],
        "textParts": [],
        "textFieldCount": 0,
        "numericFieldCount": 0,
    }


def finalize_feature_bundle(bundle):
    bundle["numeric"]["text_field_count"] = float(bundle["textFieldCount"])
    bundle["numeric"]["numeric_field_count"] = float(bundle["numericFieldCount"])
    return {
        "numeric": bundle["numeric"],
        "tokens": bundle["tokens"][:512],
        "textPreview": "\n".join(bundle["textParts"])[:4000],
    }


def add_text_feature(bundle, key, value):
    normalized = normalize_text(value)
    if not normalized:
        return
    slug = slugify(key, "field")
    bundle["numeric"][f"text_length__{slug}"] = float(len(normalized))
    bundle["numeric"][f"number_count__{slug}"] = float(count_numbers(normalized))
    bundle["tokens"].append(f"field_{slug}")
    bundle["tokens"].extend(tokenize_text(slug))
    bundle["tokens"].extend(tokenize_text(normalized))
    bundle["textParts"].append(f"{slug} {normalized}")
    bundle["textFieldCount"] += 1


def add_numeric_feature(bundle, key, value):
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return
    if not math.isfinite(parsed):
        return
    slug = slugify(key, "metric")
    bundle["numeric"][f"value__{slug}"] = parsed
    bundle["tokens"].append(f"metric_{slug}")
    bundle["numericFieldCount"] += 1


def collect_selector_features(selector_results):
    if not isinstance(selector_results, dict):
        return None

    bundle = build_feature_bundle()
    selector_count = 0
    text_selector_count = 0
    exists_true_count = 0

    for raw_name, entry in selector_results.items():
        if not isinstance(entry, dict):
            continue
        selector_count += 1
        name = slugify(
            entry.get("name") or raw_name or "selector", slugify(raw_name, "selector")
        )
        bundle["numeric"][f"present__{name}"] = 1.0
        bundle["tokens"].append(f"selector_{name}")
        mode = entry.get("mode")
        if mode:
            bundle["tokens"].append(f"mode_{slugify(mode, 'mode')}")

        result = entry.get("result")
        if isinstance(result, str):
            normalized = normalize_text(result)
            bundle["numeric"][f"text_length__{name}"] = float(len(normalized))
            bundle["numeric"][f"line_count__{name}"] = float(
                len([part for part in str(result).splitlines() if part.strip()])
            )
            bundle["numeric"][f"number_count__{name}"] = float(count_numbers(result))
            if normalized:
                text_selector_count += 1
                bundle["textParts"].append(f"{name} {normalized}")
                bundle["tokens"].extend(tokenize_text(name))
                bundle["tokens"].extend(tokenize_text(normalized))
            continue

        if not isinstance(result, dict):
            continue

        value = result.get("value") if isinstance(result.get("value"), dict) else None
        if isinstance(value, dict) and isinstance(value.get("exists"), bool):
            exists = bool(value["exists"])
            bundle["numeric"][f"exists__{name}"] = 1.0 if exists else 0.0
            if exists:
                exists_true_count += 1
            count = value.get("count")
            if isinstance(count, (int, float)):
                bundle["numeric"][f"count__{name}"] = float(count)
            bundle["tokens"].append(f"exists_{name}" if exists else f"missing_{name}")
            continue

        fallback_text = normalize_text(json.dumps(result, ensure_ascii=False))
        if not fallback_text:
            continue
        text_selector_count += 1
        bundle["numeric"][f"text_length__{name}"] = float(len(fallback_text))
        bundle["numeric"][f"number_count__{name}"] = float(count_numbers(fallback_text))
        bundle["textParts"].append(f"{name} {fallback_text}")
        bundle["tokens"].extend(tokenize_text(name))
        bundle["tokens"].extend(tokenize_text(fallback_text))

    bundle["numeric"]["selector_count"] = float(selector_count)
    bundle["numeric"]["text_selector_count"] = float(text_selector_count)
    bundle["numeric"]["exists_true_count"] = float(exists_true_count)
    return finalize_feature_bundle(bundle)


def collect_context_features(metadata, runtime_event_override=None):
    if not isinstance(metadata, dict):
        return None

    runtime_event = (
        runtime_event_override
        if isinstance(runtime_event_override, dict)
        else metadata.get("runtimeEvent")
    )
    if not isinstance(runtime_event, dict):
        runtime_event = None

    bundle = build_feature_bundle()
    add_text_feature(bundle, "symbol", metadata.get("symbol"))
    add_text_feature(bundle, "signal_context", metadata.get("signalContext"))
    add_text_feature(bundle, "notes", metadata.get("notes"))
    add_text_feature(bundle, "source", metadata.get("source"))
    tab = metadata.get("tab")
    if not isinstance(tab, dict):
        tab = {}
    add_text_feature(bundle, "tab_title", tab.get("title") or metadata.get("tabTitle"))
    add_numeric_feature(bundle, "has_runtime_event", 1 if runtime_event else 0)

    note_pattern_hint = extract_known_pattern(
        metadata.get("notes"), metadata.get("signalContext")
    )
    if note_pattern_hint:
        add_text_feature(bundle, "note_pattern_hint", note_pattern_hint)

    if runtime_event:
        hypercoin = (
            runtime_event.get("hypercoin")
            if isinstance(runtime_event.get("hypercoin"), dict)
            else None
        )
        runtime_type_slug = slugify(runtime_event.get("type"), "")
        runtime_setup_label = compose_setup_label(
            runtime_event.get("setup_type") or (hypercoin or {}).get("setup_type"),
            runtime_event.get("side") or (hypercoin or {}).get("side"),
        )
        runtime_stage = event_stage(runtime_type_slug)
        runtime_pattern_hint = extract_known_pattern(
            runtime_event.get("type"),
            runtime_event.get("signalContext"),
            runtime_event.get("reason"),
            runtime_event.get("setup_type"),
            runtime_setup_label,
        )
        runtime_trade_metric_count = count_defined_values(
            [
                runtime_event.get("net_ev_bps"),
                runtime_event.get("expected_move_bps"),
                runtime_event.get("funding_cost_bps"),
                runtime_event.get("price_change_pct"),
                runtime_event.get("volume_ratio"),
            ]
        )
        runtime_guard_metric_count = count_defined_values(
            [runtime_event.get("leverage"), runtime_event.get("notional_usdc")]
        )
        runtime_type_setup_combo = ":".join(
            part
            for part in [
                runtime_type_slug,
                runtime_setup_label or runtime_pattern_hint or "none",
            ]
            if part
        )

        hypercoin_type_slug = slugify(
            (hypercoin or {}).get("event") or (hypercoin or {}).get("type"), ""
        )
        hypercoin_setup_label = compose_setup_label(
            (hypercoin or {}).get("setup_type"), (hypercoin or {}).get("side")
        )
        hypercoin_stage = event_stage(hypercoin_type_slug)
        hypercoin_pattern_hint = extract_known_pattern(
            (hypercoin or {}).get("event"),
            (hypercoin or {}).get("signalContext")
            or (hypercoin or {}).get("signal_context"),
            (hypercoin or {}).get("reason"),
            (hypercoin or {}).get("setup_type"),
            hypercoin_setup_label,
        )
        hypercoin_trade_metric_count = count_defined_values(
            [
                (hypercoin or {}).get("net_ev_bps"),
                (hypercoin or {}).get("expected_move_bps"),
                (hypercoin or {}).get("funding_cost_bps"),
                (hypercoin or {}).get("price_change_pct"),
                (hypercoin or {}).get("volume_ratio"),
            ]
        )
        hypercoin_guard_metric_count = count_defined_values(
            [(hypercoin or {}).get("leverage"), (hypercoin or {}).get("notional_usdc")]
        )
        hypercoin_type_setup_combo = ":".join(
            part
            for part in [
                hypercoin_type_slug,
                hypercoin_setup_label or hypercoin_pattern_hint or "none",
            ]
            if part
        )

        runtime_conflict = bool(
            (
                note_pattern_hint
                and runtime_pattern_hint
                and note_pattern_hint != runtime_pattern_hint
            )
            or (
                note_pattern_hint
                and hypercoin_pattern_hint
                and note_pattern_hint != hypercoin_pattern_hint
            )
        )
        add_numeric_feature(
            bundle, "runtime_pattern_conflict", 1 if runtime_conflict else 0
        )
        add_text_feature(
            bundle,
            "context_pattern_primary",
            note_pattern_hint
            or hypercoin_pattern_hint
            or runtime_pattern_hint
            or runtime_setup_label
            or runtime_event.get("type")
            or "",
        )

        if not runtime_conflict:
            add_text_feature(bundle, "runtime_type", runtime_event.get("type"))
            add_text_feature(
                bundle, "runtime_signal_context", runtime_event.get("signalContext")
            )
            add_text_feature(bundle, "runtime_side", runtime_event.get("side"))
            add_text_feature(
                bundle, "runtime_setup_type", runtime_event.get("setup_type")
            )
            add_text_feature(bundle, "runtime_setup_label", runtime_setup_label)
            add_text_feature(bundle, "runtime_reason", runtime_event.get("reason"))
            add_text_feature(
                bundle,
                "runtime_bias",
                runtime_event.get("bias") or runtime_event.get("intel_bias"),
            )
            add_text_feature(bundle, "runtime_source", runtime_event.get("source"))
            add_text_feature(bundle, "runtime_channel", runtime_event.get("channel"))
            add_text_feature(bundle, "runtime_pattern_hint", runtime_pattern_hint or "")
            add_text_feature(bundle, "runtime_stage", runtime_stage or "")
            add_text_feature(
                bundle, "runtime_type_setup_combo", runtime_type_setup_combo
            )
            add_numeric_feature(
                bundle, "runtime_confidence", runtime_event.get("confidence")
            )
            add_numeric_feature(
                bundle,
                "runtime_intel_confidence",
                runtime_event.get("intel_confidence"),
            )
            add_numeric_feature(
                bundle,
                "runtime_intel_score",
                runtime_event.get("intel_score", runtime_event.get("score")),
            )
            add_numeric_feature(
                bundle, "runtime_net_ev_bps", runtime_event.get("net_ev_bps")
            )
            add_numeric_feature(
                bundle,
                "runtime_expected_move_bps",
                runtime_event.get("expected_move_bps"),
            )
            add_numeric_feature(
                bundle,
                "runtime_funding_cost_bps",
                runtime_event.get("funding_cost_bps"),
            )
            add_numeric_feature(
                bundle, "runtime_leverage", runtime_event.get("leverage")
            )
            add_numeric_feature(
                bundle, "runtime_notional_usdc", runtime_event.get("notional_usdc")
            )
            add_numeric_feature(
                bundle,
                "runtime_price_change_pct",
                runtime_event.get("price_change_pct"),
            )
            add_numeric_feature(
                bundle, "runtime_volume_ratio", runtime_event.get("volume_ratio")
            )
            add_numeric_feature(
                bundle, "runtime_trade_metric_count", runtime_trade_metric_count
            )
            add_numeric_feature(
                bundle, "runtime_guard_metric_count", runtime_guard_metric_count
            )
            add_numeric_feature(
                bundle,
                "runtime_has_trade_metrics",
                1 if runtime_trade_metric_count > 0 else 0,
            )
            add_numeric_feature(
                bundle,
                "runtime_has_guard_metrics",
                1 if runtime_guard_metric_count > 0 else 0,
            )
            add_numeric_feature(
                bundle, "runtime_has_setup_label", 1 if runtime_setup_label else 0
            )
            add_numeric_feature(
                bundle,
                "runtime_is_order_intent",
                1 if runtime_type_slug == "order-intent" else 0,
            )
            add_numeric_feature(
                bundle,
                "runtime_is_breakout_candidate",
                1 if runtime_type_slug == "breakout-candidate" else 0,
            )
            add_numeric_feature(
                bundle,
                "runtime_is_risk_block",
                1 if runtime_type_slug == "risk-block" else 0,
            )

        if hypercoin and not runtime_conflict:
            add_text_feature(
                bundle,
                "hypercoin_event",
                hypercoin.get("event") or hypercoin.get("type"),
            )
            add_text_feature(bundle, "hypercoin_side", hypercoin.get("side"))
            add_text_feature(
                bundle, "hypercoin_setup_type", hypercoin.get("setup_type")
            )
            add_text_feature(bundle, "hypercoin_setup_label", hypercoin_setup_label)
            add_text_feature(bundle, "hypercoin_reason", hypercoin.get("reason"))
            add_text_feature(
                bundle,
                "hypercoin_signal_context",
                hypercoin.get("signalContext") or hypercoin.get("signal_context"),
            )
            add_text_feature(
                bundle,
                "hypercoin_bias",
                hypercoin.get("bias") or hypercoin.get("intel_bias"),
            )
            add_text_feature(
                bundle, "hypercoin_pattern_hint", hypercoin_pattern_hint or ""
            )
            add_text_feature(bundle, "hypercoin_stage", hypercoin_stage or "")
            add_text_feature(
                bundle, "hypercoin_type_setup_combo", hypercoin_type_setup_combo
            )
            add_numeric_feature(
                bundle, "hypercoin_confidence", hypercoin.get("confidence")
            )
            add_numeric_feature(
                bundle, "hypercoin_intel_confidence", hypercoin.get("intel_confidence")
            )
            add_numeric_feature(
                bundle,
                "hypercoin_intel_score",
                hypercoin.get("intel_score", hypercoin.get("score")),
            )
            add_numeric_feature(
                bundle, "hypercoin_net_ev_bps", hypercoin.get("net_ev_bps")
            )
            add_numeric_feature(
                bundle,
                "hypercoin_expected_move_bps",
                hypercoin.get("expected_move_bps"),
            )
            add_numeric_feature(
                bundle, "hypercoin_funding_cost_bps", hypercoin.get("funding_cost_bps")
            )
            add_numeric_feature(bundle, "hypercoin_leverage", hypercoin.get("leverage"))
            add_numeric_feature(
                bundle, "hypercoin_notional_usdc", hypercoin.get("notional_usdc")
            )
            add_numeric_feature(
                bundle, "hypercoin_price_change_pct", hypercoin.get("price_change_pct")
            )
            add_numeric_feature(
                bundle, "hypercoin_volume_ratio", hypercoin.get("volume_ratio")
            )
            add_numeric_feature(
                bundle, "hypercoin_trade_metric_count", hypercoin_trade_metric_count
            )
            add_numeric_feature(
                bundle, "hypercoin_guard_metric_count", hypercoin_guard_metric_count
            )
            add_numeric_feature(
                bundle,
                "hypercoin_has_trade_metrics",
                1 if hypercoin_trade_metric_count > 0 else 0,
            )
            add_numeric_feature(
                bundle,
                "hypercoin_has_guard_metrics",
                1 if hypercoin_guard_metric_count > 0 else 0,
            )
            add_numeric_feature(
                bundle, "hypercoin_has_setup_label", 1 if hypercoin_setup_label else 0
            )
            add_numeric_feature(
                bundle,
                "hypercoin_is_order_intent",
                1 if hypercoin_type_slug == "order-intent" else 0,
            )
            add_numeric_feature(
                bundle,
                "hypercoin_is_breakout_candidate",
                1 if hypercoin_type_slug == "breakout-candidate" else 0,
            )
            add_numeric_feature(
                bundle,
                "hypercoin_is_risk_block",
                1 if hypercoin_type_slug == "risk-block" else 0,
            )

        if note_pattern_hint and hypercoin_pattern_hint:
            add_numeric_feature(
                bundle,
                "pattern_conflict_note_vs_hypercoin",
                0 if note_pattern_hint == hypercoin_pattern_hint else 1,
            )
        if runtime_pattern_hint and hypercoin_pattern_hint:
            add_numeric_feature(
                bundle,
                "pattern_conflict_runtime_vs_hypercoin",
                0 if runtime_pattern_hint == hypercoin_pattern_hint else 1,
            )
        if note_pattern_hint and runtime_pattern_hint:
            add_numeric_feature(
                bundle,
                "pattern_conflict_note_vs_runtime",
                0 if note_pattern_hint == runtime_pattern_hint else 1,
            )

    return finalize_feature_bundle(bundle)


def infer_selector_features(image_path, selectors_path=None):
    candidate_path = selectors_path or os.path.join(
        os.path.dirname(image_path), "selectors.json"
    )
    if not candidate_path or not os.path.exists(candidate_path):
        return None
    try:
        return collect_selector_features(read_json(candidate_path))
    except Exception:
        return None


def infer_context_features(image_path, metadata_path=None, runtime_event_path=None):
    metadata_candidate = metadata_path or os.path.join(
        os.path.dirname(image_path), "metadata.json"
    )
    runtime_candidate = runtime_event_path or os.path.join(
        os.path.dirname(image_path), "runtime-event.json"
    )

    metadata = None
    if metadata_candidate and os.path.exists(metadata_candidate):
        try:
            metadata = read_json(metadata_candidate)
        except Exception:
            metadata = None

    runtime_event = None
    if isinstance(metadata, dict) and isinstance(metadata.get("runtimeEvent"), dict):
        runtime_event = metadata.get("runtimeEvent")
    elif runtime_candidate and os.path.exists(runtime_candidate):
        try:
            runtime_event = read_json(runtime_candidate)
        except Exception:
            runtime_event = None

    if metadata is None and runtime_event is None:
        return None
    return collect_context_features(metadata or {}, runtime_event)


def paeth_predictor(a, b, c):
    p = a + b - c
    pa = abs(p - a)
    pb = abs(p - b)
    pc = abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    if pb <= pc:
        return b
    return c


def decode_png(path):
    with open(path, "rb") as handle:
        data = handle.read()

    if not data.startswith(PNG_SIGNATURE):
        raise ValueError(f"Unsupported image file: {path}")

    position = len(PNG_SIGNATURE)
    width = height = bit_depth = color_type = interlace = None
    idat_chunks = []

    while position < len(data):
        length = struct.unpack(">I", data[position : position + 4])[0]
        position += 4
        chunk_type = data[position : position + 4]
        position += 4
        chunk_data = data[position : position + length]
        position += length + 4

        if chunk_type == b"IHDR":
            (
                width,
                height,
                bit_depth,
                color_type,
                _compression,
                _filter_method,
                interlace,
            ) = struct.unpack(">IIBBBBB", chunk_data)
        elif chunk_type == b"IDAT":
            idat_chunks.append(chunk_data)
        elif chunk_type == b"IEND":
            break

    if (
        width is None
        or height is None
        or bit_depth is None
        or color_type is None
        or interlace is None
    ):
        raise ValueError(f"PNG header is incomplete: {path}")

    width = int(width)
    height = int(height)
    bit_depth = int(bit_depth)
    color_type = int(color_type)
    interlace = int(interlace)

    if bit_depth != 8:
        raise ValueError(f"Unsupported PNG bit depth: {bit_depth}")
    if interlace != 0:
        raise ValueError("Interlaced PNG files are not supported")

    channels_by_type = {0: 1, 2: 3, 4: 2, 6: 4}
    if color_type not in channels_by_type:
        raise ValueError(f"Unsupported PNG color type: {color_type}")

    bytes_per_pixel = channels_by_type[color_type]
    payload = zlib.decompress(b"".join(idat_chunks))
    stride = width * bytes_per_pixel
    rows = []
    cursor = 0
    previous = [0] * stride

    for _ in range(height):
        filter_type = payload[cursor]
        cursor += 1
        raw = list(payload[cursor : cursor + stride])
        cursor += stride
        recon = [0] * stride
        for index, value in enumerate(raw):
            left = recon[index - bytes_per_pixel] if index >= bytes_per_pixel else 0
            up = previous[index]
            up_left = (
                previous[index - bytes_per_pixel] if index >= bytes_per_pixel else 0
            )
            if filter_type == 0:
                recon[index] = value
            elif filter_type == 1:
                recon[index] = (value + left) & 0xFF
            elif filter_type == 2:
                recon[index] = (value + up) & 0xFF
            elif filter_type == 3:
                recon[index] = (value + ((left + up) // 2)) & 0xFF
            elif filter_type == 4:
                recon[index] = (value + paeth_predictor(left, up, up_left)) & 0xFF
            else:
                raise ValueError(f"Unsupported PNG filter type: {filter_type}")
        rows.append(recon)
        previous = recon

    pixels = []
    for row in rows:
        gray_row = []
        for index in range(0, len(row), bytes_per_pixel):
            if color_type == 0:
                gray = row[index]
            elif color_type == 2:
                red, green, blue = row[index : index + 3]
                gray = int(0.299 * red + 0.587 * green + 0.114 * blue)
            elif color_type == 4:
                gray = row[index]
            else:
                red, green, blue = row[index : index + 3]
                gray = int(0.299 * red + 0.587 * green + 0.114 * blue)
            gray_row.append(gray)
        pixels.append(gray_row)

    return width, height, pixels


def vectorize_png(path, image_size):
    width, height, pixels = decode_png(path)
    vector = []
    for target_y in range(image_size):
        source_y = min(height - 1, int(target_y * height / image_size))
        row = pixels[source_y]
        for target_x in range(image_size):
            source_x = min(width - 1, int(target_x * width / image_size))
            vector.append(row[source_x] / 255.0)
    return vector


def l2_normalize(vector):
    norm = math.sqrt(sum(value * value for value in vector))
    if norm <= 0:
        return list(vector)
    return [value / norm for value in vector]


def cosine_similarity(a, b):
    dot = 0.0
    norm_a = 0.0
    norm_b = 0.0
    for value_a, value_b in zip(a, b):
        dot += value_a * value_b
        norm_a += value_a * value_a
        norm_b += value_b * value_b
    if norm_a <= 0 or norm_b <= 0:
        return 0.0
    return dot / math.sqrt(norm_a * norm_b)


def infer_selector_features_from_record(record):
    return infer_selector_features(
        record.get("imagePath", ""), record.get("selectorResultsPath")
    )


def infer_context_features_from_record(record):
    return infer_context_features(
        record.get("imagePath", ""),
        metadata_path=record.get("metadataPath"),
        runtime_event_path=record.get("runtimeEventPath"),
    )


def build_feature_space(records, feature_key, infer_fn, hash_bins):
    numeric_keys = set()
    numeric_scales = {}
    records_with_features = 0

    for record in records:
        feature_bundle = record.get(feature_key)
        if not isinstance(feature_bundle, dict):
            feature_bundle = infer_fn(record)
        if not isinstance(feature_bundle, dict):
            continue
        records_with_features += 1
        numeric = feature_bundle.get("numeric")
        if not isinstance(numeric, dict):
            continue
        for key, value in numeric.items():
            if not isinstance(value, (int, float)):
                continue
            numeric_keys.add(key)
            transformed = math.log1p(abs(float(value)))
            numeric_scales[key] = max(numeric_scales.get(key, 0.0), transformed)

    return {
        "enabled": records_with_features > 0,
        "hashBins": hash_bins,
        "numericKeys": sorted(numeric_keys),
        "numericScales": {
            key: (numeric_scales.get(key, 0.0) or 1.0) for key in numeric_keys
        },
        "recordsWithFeatures": records_with_features,
    }


def hash_token(token, bins):
    digest = hashlib.sha1(token.encode("utf-8")).hexdigest()
    return int(digest[:8], 16) % bins


def vectorize_feature_bundle(feature_bundle, feature_space):
    if not feature_space or not feature_space.get("enabled"):
        return []

    numeric_keys = feature_space.get("numericKeys", [])
    numeric_scales = feature_space.get("numericScales", {})
    numeric = feature_bundle.get("numeric") if isinstance(feature_bundle, dict) else {}
    if not isinstance(numeric, dict):
        numeric = {}

    numeric_values = []
    for key in numeric_keys:
        raw_value = float(numeric.get(key, 0.0) or 0.0)
        transformed = math.copysign(math.log1p(abs(raw_value)), raw_value)
        scale = float(numeric_scales.get(key, 1.0) or 1.0)
        numeric_values.append(transformed / scale if scale > 0 else transformed)

    hash_bins = int(feature_space.get("hashBins", 0) or 0)
    token_bins = [0.0] * hash_bins
    if hash_bins > 0 and isinstance(feature_bundle, dict):
        for token in feature_bundle.get("tokens", []):
            token_bins[hash_token(str(token), hash_bins)] += 1.0

    return l2_normalize(numeric_values + token_bins)


def build_record_vector(
    record,
    image_size,
    selector_space,
    context_space,
    image_weight,
    selector_weight,
    context_weight,
):
    image_vector = l2_normalize(vectorize_png(record["imagePath"], image_size))
    selector_bundle = (
        record.get("selectorFeatures") if isinstance(record, dict) else None
    )
    if not isinstance(selector_bundle, dict):
        selector_bundle = infer_selector_features_from_record(record)
    context_bundle = record.get("contextFeatures") if isinstance(record, dict) else None
    if not isinstance(context_bundle, dict):
        context_bundle = infer_context_features_from_record(record)

    selector_vector = vectorize_feature_bundle(selector_bundle, selector_space)
    context_vector = vectorize_feature_bundle(context_bundle, context_space)

    weighted_image = [image_weight * value for value in image_vector]
    weighted_selector = [selector_weight * value for value in selector_vector]
    weighted_context = [context_weight * value for value in context_vector]
    return weighted_image + weighted_selector + weighted_context


def compute_centroids(
    records,
    image_size,
    selector_space,
    context_space,
    image_weight,
    selector_weight,
    context_weight,
):
    grouped = defaultdict(list)
    for record in records:
        grouped[record["label"]].append(
            build_record_vector(
                record,
                image_size,
                selector_space,
                context_space,
                image_weight,
                selector_weight,
                context_weight,
            )
        )

    centroids = {}
    for label, vectors in grouped.items():
        dimension = len(vectors[0])
        mean = [0.0] * dimension
        for vector in vectors:
            for index, value in enumerate(vector):
                mean[index] += value
        count = float(len(vectors))
        centroids[label] = [value / count for value in mean]
    return centroids


def predict_image(
    model,
    image_path,
    selector_features=None,
    selectors_path=None,
    context_features=None,
    metadata_path=None,
    runtime_event_path=None,
):
    selector_space = model.get("selectorFeatureConfig", {"enabled": False})
    context_space = model.get("contextFeatureConfig", {"enabled": False})
    if not isinstance(selector_features, dict):
        selector_features = infer_selector_features(image_path, selectors_path)
    if not isinstance(context_features, dict):
        context_features = infer_context_features(
            image_path, metadata_path, runtime_event_path
        )

    record = {
        "imagePath": image_path,
        "selectorFeatures": selector_features,
        "contextFeatures": context_features,
        "selectorResultsPath": selectors_path,
        "metadataPath": metadata_path,
        "runtimeEventPath": runtime_event_path,
    }
    vector = build_record_vector(
        record,
        int(model["imageSize"]),
        selector_space,
        context_space,
        float(model.get("imageWeight", 1.0)),
        float(model.get("selectorWeight", 0.35)),
        float(model.get("contextWeight", 0.25)),
    )

    predictions = []
    for label in model["labels"]:
        centroid = model["centroids"][label]
        predictions.append(
            {"label": label, "score": cosine_similarity(vector, centroid)}
        )
    predictions.sort(key=lambda item: item["score"], reverse=True)
    return {
        "imagePath": image_path,
        "selectorFeaturesUsed": bool(selector_features),
        "contextFeaturesUsed": bool(context_features),
        "predictions": predictions,
    }


def evaluate(model, records):
    if not records:
        return None
    correct = 0
    samples = []
    for record in records:
        result = predict_image(
            model,
            record["imagePath"],
            selector_features=record.get("selectorFeatures"),
            selectors_path=record.get("selectorResultsPath"),
            context_features=record.get("contextFeatures"),
            metadata_path=record.get("metadataPath"),
            runtime_event_path=record.get("runtimeEventPath"),
        )
        predicted = result["predictions"][0]["label"]
        if predicted == record["label"]:
            correct += 1
        samples.append(
            {
                "imagePath": record["imagePath"],
                "expected": record["label"],
                "predicted": predicted,
                "score": result["predictions"][0]["score"],
                "selectorFeaturesUsed": result["selectorFeaturesUsed"],
                "contextFeaturesUsed": result["contextFeaturesUsed"],
            }
        )
    return {
        "count": len(records),
        "correct": correct,
        "accuracy": correct / float(len(records)),
        "samples": samples[:20],
    }


def train(args):
    train_records = read_jsonl(args.dataset)
    if not train_records:
        raise SystemExit("Training dataset is empty")

    labels = sorted({record["label"] for record in train_records})
    selector_space = build_feature_space(
        train_records,
        "selectorFeatures",
        infer_selector_features_from_record,
        args.selector_hash_bins,
    )
    context_space = build_feature_space(
        train_records,
        "contextFeatures",
        infer_context_features_from_record,
        args.context_hash_bins,
    )
    centroids = compute_centroids(
        train_records,
        args.image_size,
        selector_space,
        context_space,
        args.image_weight,
        args.selector_weight,
        args.context_weight,
    )
    model = {
        "modelType": "nearest-centroid-grayscale-sidecar-v3",
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "imageSize": args.image_size,
        "imageWeight": args.image_weight,
        "selectorWeight": args.selector_weight,
        "contextWeight": args.context_weight,
        "labels": labels,
        "trainCount": len(train_records),
        "selectorFeatureConfig": selector_space,
        "contextFeatureConfig": context_space,
        "centroids": centroids,
    }

    if args.val_dataset and os.path.exists(args.val_dataset):
        val_records = read_jsonl(args.val_dataset)
        model["validation"] = evaluate(model, val_records)

    write_json(args.model_out, model)
    print(
        json.dumps(
            {
                "modelOut": args.model_out,
                "labels": labels,
                "trainCount": len(train_records),
                "selectorFeatureConfig": selector_space,
                "contextFeatureConfig": context_space,
                "validation": model.get("validation"),
            },
            indent=2,
        )
    )


def predict(args):
    with open(args.model, "r", encoding="utf-8") as handle:
        model = json.load(handle)

    selector_features = (
        read_json(args.selector_features) if args.selector_features else None
    )
    context_features = (
        read_json(args.context_features) if args.context_features else None
    )

    print(
        json.dumps(
            predict_image(
                model,
                args.image,
                selector_features=selector_features,
                selectors_path=args.selectors,
                context_features=context_features,
                metadata_path=args.metadata,
                runtime_event_path=args.runtime_event,
            ),
            indent=2,
        )
    )


def main():
    parser = argparse.ArgumentParser()
    subparsers = parser.add_subparsers(dest="command", required=True)

    train_parser = subparsers.add_parser("train")
    train_parser.add_argument("--dataset", required=True)
    train_parser.add_argument("--val-dataset")
    train_parser.add_argument("--model-out", required=True)
    train_parser.add_argument("--image-size", type=int, default=32)
    train_parser.add_argument("--image-weight", type=float, default=0.5)
    train_parser.add_argument("--selector-weight", type=float, default=0.2)
    train_parser.add_argument("--context-weight", type=float, default=1.25)
    train_parser.add_argument("--selector-hash-bins", type=int, default=128)
    train_parser.add_argument("--context-hash-bins", type=int, default=128)
    train_parser.set_defaults(func=train)

    predict_parser = subparsers.add_parser("predict")
    predict_parser.add_argument("--model", required=True)
    predict_parser.add_argument("--image", required=True)
    predict_parser.add_argument("--selectors")
    predict_parser.add_argument("--selector-features")
    predict_parser.add_argument("--metadata")
    predict_parser.add_argument("--runtime-event")
    predict_parser.add_argument("--context-features")
    predict_parser.set_defaults(func=predict)

    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
