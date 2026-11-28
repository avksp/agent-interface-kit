# Build a static HTML/CSS UI kit

[Russian version](../ru/how-to/build-html-kit.md)

Use an AIK CLI build that supports `kit-v1`. The CLI uses the same macOS arm64 and Node.js requirements as the site profile.

## Save the source

1. Open the design and the AIK Figma Exporter in Figma Desktop.
2. Select one visible frame, local component, instance, variant, or component set. Choose **Capture UI kit**.
3. For a component set, enter the exact direct variant IDs. Set the required local collection modes. List any approved decorative raster leaves.
4. Select **Capture selected kit root**, then **Save ZIP**. Extract the archive into a new `capture` directory. Keep `snapshot.json`, `kit-capture.json`, and any local `assets/` together.

## Add the approved inputs

- `catalog.json` declares component keys, roles, legal states, input props, slots, events, and token types.
- `overlay.json` binds source occurrences to the catalog. It supplies explicit names, events, variants, slots, and local token bindings.
- `approval.json` binds the SHA-256 digests of the exact snapshot, capture metadata, catalog, and overlay files. Record the approval only after reviewing those bytes.

A text foreground override MAY name one opaque solid text paint in the overlay. Give the exact captured six-digit RGB value and the approved six-digit RGB replacement. The compiler retains the original capture. A changed color, invalid paint, or competing color token MUST fail before the lock is created.

[Catalog schema](../../schemas/ui-kit.v1.schema.json) · [Overlay schema](../../schemas/kit-overlay.v1.schema.json) · [Approval schema](../../schemas/kit-approval.v1.schema.json)

## Lock, compile, and verify

Run these commands from the parent of `capture`. Use a new `staging` directory on the same volume, with private permissions and no extended ACL.

```sh
mkdir -m 700 staging
aik lock --profile kit-v1 --input ./capture --catalog ./capture/catalog.json \
  --overlay ./capture/overlay.json --approval ./capture/approval.json \
  --staging-root "$(pwd -P)/staging" --out ./capture/build.lock.json
aik compile --lock ./capture/build.lock.json --out ./kit
aik verify --manifest ./kit/artifact-manifest.json
```

Use a new output directory for each clean build. Keep the lock, inputs, and toolchain together. When the toolchain identity or an approved input changes, create a new lock from the current bytes.

## Use the output

Open `kit/index.html` in the browser. Reuse BEM markup with its `styles.css` and relative assets. Use `kit.json` to find the catalog keys, variants, token values, slot markers, and event IDs. Replace a slot with local content where the host application owns it. The host handles actions. The generated kit contains zero runtime scripts.

For geometry comparisons, install or supply the same approved fonts in the consumer. Evaluate the installed kit at the required widths and 200% text size. Verify accessible names, keyboard order, contrast, and local asset loading.
