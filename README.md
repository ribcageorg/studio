# studio

Ribcage Rig Studio: visual web rig builder (drag-and-drop hardware, XYZ/RPY gizmo, custom TF frames, `rig.spec.v1` JSON + Python + client-side Joined URDF export) and embeddable line-art 3D Rig Viewer & flow-graph widgets.

## Development & Verification

```bash
npm install
npm run dev        # local Vite dev server
npm run typecheck  # TypeScript strict check
npm test           # Vitest suite
npm run build      # production app (dist/) + embed bundle (dist/embed/)
```

## Joined URDF Export (100% Client-Side)

Click **EXPORT URDF** in the top toolbar to compose a physics-grade Joined URDF directly in the browser with zero backend required:

- Preserves `<link>`, `<inertial>`, `<collision>`, `<visual>`, `<material>`, and articulated `<joint>` elements (`revolute`, `continuous`, `prismatic`, `<axis>`, `<limit>`, `<dynamics>`, `<mimic>`, `<calibration>`, `<safety_controller>`).
- Recursively merges arbitrary-depth mounts and duplicate sensors with collision-free prefixed names (`<mount>__<name>`) and emits `<link>` + fixed `<joint>` pairs for custom TF frames and cross-rig mounts.
- Synthesizes valid URDF with computed inertial tensors for primitive-body rigs and offline/GLB-only rigs.
- Supports **Download `.urdf`**, **Copy XML**, and **Download `.zip` (URDF + Meshes)** in either **STL / Original (ROS · MuJoCo)** mode (automatically converting GLB-only meshes to ROS Z-up binary `.stl` client-side) or **GLB (Compact)** mode.

## Static Web Deployment

Rig Studio builds with `base: './'` (`vite.config.ts`) so `dist/` deploys cleanly to any static host or subpath (GitHub Pages, Cloudflare Pages, R2, S3, Netlify) without a Python backend:

```bash
npm run build
# Deploy the contents of dist/ to your static host (root or subpath like /studio/)
```

### Configuring a Remote Static Catalog

Catalog URL resolution follows this precedence:

1. **URL query parameter:** `?catalog=<url>` (accepts either a base directory URL such as `https://cdn.example.com/catalog/` or a full `catalog.json` URL such as `https://cdn.example.com/catalog/catalog.json`).
2. **Build-time environment variable:** `VITE_CATALOG_URL=https://cdn.example.com/catalog/ npm run build`
3. **Local Ribcage Studio server:** `/api/catalog` (when served by `ribcage studio`).
4. **Bundled static starter catalog:** `./catalog/catalog.json`.

All relative `spec`, `glb`, `urdf`, `urdf_meshes`, and `urdf_manifest` URLs inside the catalog resolve cleanly against the active catalog base URL.
