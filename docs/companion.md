# Humanoit Companion

The [local browser preview](packages.md#browser-preview) opens Petite without Companion. Companion runs native tools such as cloth simulation and 3D hair generation on supported hardware. Projects stay in a browser-selected folder unless you [serve one from Companion](#serve-a-projects-folder).

## First use

If Humanoit shows **Allow access to Companion**, select **Request access** and then **Allow** in your browser. This lets the editor check for the app on this computer. You can also choose **Show install options** before granting access.

If you missed the prompt or blocked access in Chrome, click the sliders icon beside the site address. Turn on **Apps on device**. If the switch is missing, open **Site settings** and set **Apps on device** to **Allow**. The editor checks again when you return. If access changes while you work, the same instructions appear above the toolbar. You can keep the editor open.

1. In Chrome or Edge, choose **Copy AI instructions** and paste them into an assistant that can run commands on this computer. Or choose **Copy Terminal command** on Mac or **Copy PowerShell command** on Windows, paste it into that app and press Enter. If the browser blocks copying, copy the selected text manually.
2. Leave the installer running. It checks the ZIP against the editor’s SHA-256 digest, sets up Node.js and local tools if needed, and starts Companion. Only run commands from an editor you trust. Use **Show command** to inspect the command first. The editor checks for Companion automatically.
3. Return to the editor. Click **Connect**, allow pop-ups for the trusted site if prompted, verify the exact editor address in the companion window, then select **Allow connection**. The editor resumes the pending operation when its dependencies are ready. The editor needs Companion to display even the default character. The startup dialog stays open until you connect. You can dismiss later prompts without leaving an open workspace.
4. In editions that use a Companion character pack, review the editor file list and click **Download**. The dialog shows the installer size and the maximum editor file download separately. Node.js and Python tools download separately if needed. Companion downloads and verifies the publisher inputs. See [prerequisites](packages.md#what-a-new-computer-still-needs). Choose a Projects folder in **Open** or **Save As**.
5. Use **Check this computer** in Companion settings to test each native service with small samples. Ordinary editing does not run those tests. The first test may compile kernels. The companion remembers successful tests for one minute and failed ones for two seconds. If setup is incomplete, follow the dialog and use **Check again**.
6. With **Remember this connection** enabled, this browser reconnects after refreshes and restarts until you choose **Disconnect** in **Settings → Integrations → Companion**. Disconnect revokes this approval and ends the bundled MCP session. Clearing site data, changing browser profiles or using another editor address requires a new approval. Submitted provider jobs can still finish and incur charges. Press **Ctrl+C** in the terminal to stop Companion for every tab.

### Restart or update

If Companion stops, the editor shows **Start Companion again**. Use either copy button or the restart command printed in the terminal. The command verifies the installed release and starts it without downloading it again. It resumes unfinished tool setup when needed. Leave that terminal open. The editor reconnects automatically with a valid saved approval and never resubmits an interrupted job.

When a feature connects to Companion, the editor checks package compatibility and the minimum security revision. Optional features check their own API when you use them. A different ZIP checksum, a new guide or an editor change alone never requires an update. If a newer capability is required, the editor requests the verified release. The CLI verifies and installs an update in a separate release directory, reloads its services and reconnects the tab using its existing approval. Active jobs defer the update until the next request for that capability. An interrupted or invalid update leaves the running release available.

The official CLI checks the manifest directly at `https://humanoit.dev/companion/manifest.json` and verifies the archive and installed files. Local development uses a separate channel. Both `npm run dev` and `npm run build:web` stage the local build under `~/Humanoit/Companion/.local`. A page on localhost can request only the staged digest. The CLI never takes a URL or command from a tab.

If you see **Update Humanoit Companion**, finish active jobs and choose **Copy update command**. Press **Ctrl+C** in the terminal running Companion, run the copied command, leave it open and choose **Check again**. Reconnect if prompted. Older CLIs need this one-time upgrade. **Continue for now** keeps compatible features available. Source checkouts and standalone native launchers have a separate release lifecycle. The installer adds no login item. Previous releases, projects and private packages stay on disk.

## Where Companion keeps files

Everything Companion installs or downloads lives in one folder: `HUMANOIT_HOME` if set, otherwise `~/Humanoit` on every platform. `HUMANOIT_HOME` must be an absolute path. Companion and its installers stop with a message before writing anything if it is relative. [One module](../services/humanoit-home.mjs) resolves every location. Nothing is installed globally.

| Folder | Contents |
| --- | --- |
| `Companion/<release>` | Installed releases |
| `Tools` | Node.js downloaded by the install command when no compatible one is present |
| `PrivateAssets/Companion` | Character packages (`Packages`, `Imported`), saved connections (`connections.json`) and Nano Banana and Tripo job records (`hair-jobs`) |
| `PrivateAssets/Epic`, `Speech`, `Motion`, `Models` | Local source packs and licensed models |
| `Runtimes/safe-hair`, `Runtimes/cloth-bake`, `Runtimes/python` | Portrait hair runtime, cloth solvers and the Python that uv downloads for them |
| `Caches/uv`, `Caches/warp`, `Caches/cloth-native` | uv downloads, Warp kernels and the compiled contact library |
| `Logs` | `Companion.log` from the Mac launcher |

Your own files stay where they are, whatever `HUMANOIT_HOME` is set to, so moving or removing Companion leaves them untouched:

| Location | Contents |
| --- | --- |
| `~/Humanoit/Projects`, or `HUMANOIT_PROJECTS` if set | Projects saved by the local dev server, and by the web editor when Companion serves the folder |
| `~/Library/Application Support/Humanoit/api-keys.json` (Mac), `%LOCALAPPDATA%\Humanoit\api-keys.json` (Windows), `~/.config/humanoit/api-keys.json` (Linux) | Provider keys |

### Serve a Projects folder

The web editor normally asks you to pick a Projects folder in the browser. A headless browser cannot open that picker. Set `HUMANOIT_PROJECTS` to an absolute path, then start Companion from the same terminal with the restart command it printed. It serves that folder instead.

```sh
export HUMANOIT_PROJECTS="$HOME/Humanoit/Projects"
```

In PowerShell use `$env:HUMANOIT_PROJECTS="$HOME\Humanoit\Projects"`. The browser still needs one approved connection. Turn on **Remember this connection** so later headless runs reuse it.

While no browser folder is connected, the editor lists, opens, saves and exports through Companion. A folder chosen in the browser always takes priority. `humanoit_inspect` reports the current one as `"projects":{"source":"companion","writable":true}`.

This is off by default. When it is on, every editor you approve or already approved can list, read and save project files in that one folder, read its meshes and **Hairstyles**, and write new GLB exports. It cannot browse subfolders or replace an existing export. Companion never sends the folder’s path to the page.

Earlier versions used `~/Library/Application Support/Humanoit/safe-hair` (Mac) or `%LOCALAPPDATA%\Humanoit\safe-hair` (Windows) for the hair runtime, `~/.local/share/ultrahuman/cloth-bake` (Mac) or `%LOCALAPPDATA%\Humanoit\cloth-bake` (Windows) for the cloth solver, `~/.cache/forma/cloth`, `~/.forma/hair-jobs` and `~/Library/Logs/Humanoit`. Without `HUMANOIT_HOME`, Companion keeps using such a folder while the new one is missing, so nothing has to move.

`HUMANOIT_PACKAGES_ROOT`, `HUMANOIT_EPIC_ROOT`, `HUMANOIT_IMPORT_ROOT`, `HUMANOIT_SAFE_HAIR_HOME` and `FORMA_NEDO_HOME` still override their single location.

Outside the folder, the system keeps its own temporary files and the GPU driver's shader cache. Job and setup work folders are temporary and removed afterwards.

### Uninstalling

Stop Companion, then remove only these folders inside the data root. Companion or its setup recreates each one.

- `Companion` and `Tools`: the installed releases and Node.js.
- `Runtimes` and `Caches`: the optional solvers, their Python and their caches.
- `Logs`.

From an earlier version, the `safe-hair`, `cloth-bake`, `~/.cache/forma/cloth` and `~/Library/Logs/Humanoit` folders listed above are safe to remove in the same way.

Do not delete the data root itself. `PrivateAssets` holds your character packages, licensed source packs and saved connections, and the default root also holds `Projects`. A custom `HUMANOIT_HOME` may contain files that are not Humanoit's. Remove `PrivateAssets`, your projects or the keys file only if you no longer want them.

### What runs where

| Feature | Execution and requirements |
| --- | --- |
| Editing, project I/O, rendering and cached previews | Browser. The web editor still needs the user's licensed Epic pack and folder permissions. |
| Tailored cloth | On Apple silicon, Slouch knit and Washed hoodie can run the learned NeDO update on Metal with CPU contacts. With ROCm PyTorch on Windows or Linux x64 the same two run it on the AMD GPU. The other tailored cuts run on CPU. A CPU self-test covers installations without working GPU support. |
| Pattern garments on Apple silicon | Test Metal first. A failed Metal probe triggers a test of the portable CPU solver. |
| Pattern garments on Intel Mac | Unavailable with the pinned [Warp distribution](https://pypi.org/project/warp-lang/1.18.0/#files). Other companion services work independently. |
| Pattern garments on Windows and Linux x64 | Try Warp CUDA if a CUDA device is present. Otherwise use Warp CPU if its test succeeds. By default CUDA accelerates physics while the learned update runs on CPU. With ROCm PyTorch the AMD GPU runs the learned update and the CPU runs the physics, shown as **ROCm + CPU**. Intel GPUs use the CPU path. |
| Voice | Local inference using separately installed speech models and Python dependencies. Uses the CPU, or an AMD GPU with the optional [ONNX Runtime package](#amd-gpus). |
| 3D hair from a portrait | Optional SAFE-Hair setup on macOS 14+ or Windows 10+ x64. Internal noncommercial research only. Inference runs locally with Metal on supported Macs, CUDA on compatible NVIDIA PCs, ROCm on supported Radeon RX cards, or CPU. The Mac fitting pass uses the CPU. |
| Nano Banana and Tripo | The companion manages credentials and jobs locally. Generation sends prompts and images to Google or Tripo using the user's account and may cost money. |
| MCP | The local MCP client launches the bundled stdio process using the copied configuration. The assistant may use an external LLM. Review the client's data policy before sharing editor state. |

### Optional models and solvers

**Packages** checks installed files. Choose **Set up editor files** and press **Download** once for every missing component. Progress covers the whole set. See the [package guide](packages.md) for the inventory, local installation paths and restrictions.

**Portrait hair** can be set up in **Settings → Integrations → Companion** or **Hair → Generate**. Connect, review the components and research terms, then choose **Download**. This is a one-time download of about 1.2 GB for the model files and reference inputs, plus Python and platform-specific packages. Allow extra space during installation. No separate Python installation, API key or terminal is required. Keep Companion open. Closing the panel stops status updates until you reopen it. Setup verifies the files, builds a reference head locally and tests the models before enabling **Generate 3D Hair**. If setup fails, retry from the same panel. Verified model files are reused.

Use **Attach reference → Use photo directly** for a fully local solve. **Generate with Nano Banana** is a separate online action. Existing hairstyles and editing brushes work without installing the solver. An older Companion may still connect but lack the setup action. Update it and reconnect.

The optional runtime stays in `~/Humanoit/Runtimes/safe-hair`. Close Companion before removing that folder to uninstall the optional solver. Project files and saved hairstyles live separately. Developers can set `HUMANOIT_SAFE_HAIR_HOME` to an existing complete runtime root containing `env/.venv`, `assets`, `features` and `model/source`. This override bypasses managed installation.

Review the [SAFE-Hair notices](../public/licenses/SAFE-Hair.txt). The reference head and scalp roots come from Liwen Hu, Chongyang Ma, Linjie Luo and Hao Li, *Single-View Hair Modeling Using a Hairstyle Database* (2015). [USC-HairSalon](https://huliwenkidkid.github.io/liwenhu.github.io/) prohibits redistribution and requires citation and forwarding of public reports or papers to the principal investigator on release. The [SAFE-Hair weights](https://huggingface.co/WANGAndyYucheng/SAFE-Hair) and [face parser](https://huggingface.co/jonathandinu/face-parsing#license-and-citation) have additional terms.

**Cloth** requires a separate setup. Open the installed release directory printed by Companion. On Mac install uv and Xcode Command Line Tools, then run `sh scripts/cloth-bake/setup.sh`. On Windows install Git and uv, then run `node companion\windows\setup.mjs` in PowerShell. You don't need Visual Studio. Setup fetches pinned NeDO sources and Python packages. On Windows it installs NeDO's official prebuilt accelerator and a pinned Zig compiler (about 100 MB) from PyPI for Humanoit's contact library. On Mac it builds both with Xcode Command Line Tools. Wait for running cloth jobs to finish before setup.

From source use `npm run setup:cloth` on macOS or `scripts/cloth-bake/setup-windows.ps1` on Windows. The solver directory is `~/Humanoit/Runtimes/cloth-bake`. Setup keeps uv's cache and the Python it downloads in the same folder. Set `HUMANOIT_HOME` or `FORMA_NEDO_HOME` consistently for setup and launch to change it.

**Experimental CUDA graph update (pattern garments only).** To also run the learned update on NVIDIA GPUs, install a [CUDA build of PyTorch](https://pytorch.org/get-started/locally/) in the cloth solver's core `venv` (not the Metal environment). Set `HUMANOIT_CUDA_GRAPH=1` before starting Companion. Check the garment probe or job's `device` field for `CUDA graph network`. Unset the variable and restart to revert. Normal setup does not install or import PyTorch.

This uses the existing checkpoint, FP32 math, contact rules and iteration count. Floating-point reduction order can change individual folds. Expect extra startup time and GPU memory use; short jobs may not benefit. If CUDA PyTorch is missing, the CUDA physics backend still uses the CPU network. Test with `python tests/companion/garment_cuda_test.py` in that venv, with `PYTHONPATH` pointing to the solver's `source` and `metal/src` directories.

#### AMD GPUs

| Feature | Linux x64 | Windows x64 |
| --- | --- | --- |
| Cloth | ROCm 7.14 build of PyTorch | ROCm 10.2 build of PyTorch from AMD, desktop Radeon RX 6000, 7000 and 9000 |
| Portrait hair | No managed setup. A complete runtime in `HUMANOIT_SAFE_HAIR_HOME` with ROCm PyTorch works | Installed from the hair panel for the same cards |
| Voice | `onnxruntime-rocm` | `onnxruntime-directml` |

Cloth setup looks for a dedicated AMD GPU and installs ROCm PyTorch when it finds one. It skips this on a computer with a working NVIDIA GPU. Expect a download of about 1.2 GB on Windows and several GB on Linux. The CPU solver is installed and tested first, and stays in use if the ROCm test fails. To choose yourself, pass a backend to setup:

```sh
sh scripts/cloth-bake/setup.sh --backend rocm
```

```powershell
node companion\windows\setup.mjs --backend rocm
```

Set these variables before starting Companion or setup.

| Variable | Effect |
| --- | --- |
| `HUMANOIT_BACKEND` | `auto` (default), `metal`, `cuda`, `rocm` or `cpu`. A chosen GPU that fails its test still falls back to the CPU. |
| `HUMANOIT_ROCM_GRAPH` | `0` turns the ROCm cloth update off. It is on once ROCm PyTorch is installed. |
| `HUMANOIT_CUDA_GRAPH` | `1` turns the CUDA cloth update on. It is off by default. |
| `HUMANOIT_GPU_GRAPH` | `1` or `0` for both. The variable for one backend wins. |
| `HSA_OVERRIDE_GFX_VERSION` | Linux only. Runs an unlisted consumer GPU as a listed one, such as `10.3.0` for RX 6000 or `11.0.0` for RX 7000. Unsupported by AMD. |
| `HIP_VISIBLE_DEVICES` | Selects one GPU on a computer with several, such as `0`. |

The learned update is a small network that exchanges data with the CPU at every step. A fast CPU can match or beat the GPU on small garments. Compare the `seconds` value of two bakes and set `HUMANOIT_ROCM_GRAPH=0` if the CPU is quicker.

For voice, install [the Windows](../scripts/speech/requirements-directml.txt) or [Linux](../scripts/speech/requirements-rocm.txt) AMD requirements in `Speech/.venv` instead of the standard file. All ONNX Runtime packages install the same Python module, so run `pip uninstall onnxruntime onnxruntime-gpu onnxruntime-rocm onnxruntime-migraphx onnxruntime-directml` first. The Linux package needs glibc 2.34 or later, such as Ubuntu 22.04. Voice uses `ROCMExecutionProvider`, then `MIGraphXExecutionProvider`, on Linux and `DmlExecutionProvider` on Windows. It repeats a failed bake on the CPU. If the driver ends the whole process instead, voice shows as unavailable. Set `HUMANOIT_BACKEND=cpu` and restart Companion.

Vulkan is not an option for these solvers. PyTorch has no general Vulkan backend for them and Warp compiles its kernels only for CPU and CUDA. Replacing them means rewriting the contact search, forces and network as shaders. WebGPU with WGSL is the better target for that work. One version would cover AMD, NVIDIA, Intel and Apple GPUs and could run in the editor without Companion.

Test with `python tests/companion/amd_backend_test.py` and, in the cloth solver's core `venv`, `python tests/companion/rocm_optimizer_test.py`.

The probe runs a small solve including collision, fold and stitch constraints. The two cloth services test their devices independently. On Apple silicon the tailored probe also counts learned updates on Metal through MLX. A failed Metal probe triggers a separate CPU test. Missing runtimes leave the authored cut available in the Library. Install the solver to settle loose garments over their lower layers.

In the Clothing inspector, check the fit and device on the garment itself. **Metal + CPU** or **ROCm + CPU** means the neural update runs on the GPU while integration and contact checks use the CPU. Browser caches distinguish backend results. A saved, authored drape stays portable. Different solvers can yield different folds, and a successful probe does not guarantee that every mesh will settle or be free of clipping.

**Voice** requires `~/Humanoit/PrivateAssets/Speech`. The public installer neither includes the required `face.bin` face-control mapping nor provides a tool to generate it from MetaHuman DNA. Without the mapping, Voice is unavailable even when the editor is fully installed. If you already have the mapping, also provide the licensed `epic/Source/MetaHumanSpeech2Face/Private/DataDefs.h` and the audio encoder and animation decoder assets under `epic/data`. Install [the requirements](../scripts/speech/requirements.txt) in `Speech/.venv`. A short silence sample verifies the actual mapping and output. The bundle excludes private models and licensed packs.

**AI services** use **Settings → Integrations → Nano Banana** or **Tripo**. The local settings file is `~/Library/Application Support/Humanoit/api-keys.json` on Mac and `%LOCALAPPDATA%\Humanoit\api-keys.json` on Windows. The file stores credentials as plain JSON under the local account. The settings API returns presence flags and permissions. A new key passes from its input field to the companion. It is never included in a project or the MCP instructions. If a paid request loses its response, check the provider before resubmitting.

## Shared architecture

The [CLI installer](../companion/install.mjs) and optional native launchers start [one Node entry point](../companion/main.mjs). It reuses the editor's local middleware modules on a narrow set of authenticated routes. The [listener](../companion/server.mjs) binds only to `127.0.0.1:5868`. It exposes read-only access to exact catalogued pack files and accepts empty install requests for named packages. It has no general file, command or project endpoint. The site must run on a dedicated, trusted origin.

The [browser client](../src/platform/web/companion.js) waits for explicit use. An unpaired status request reveals the service identifier, protocol and support for remembering connections. Approval is a separate, non-embeddable loopback window. It validates the requested origin and uses a single-use challenge. The page verifies the popup, its origin and a random nonce. The grant is bound to the exact editor origin. The popup explicitly states when the grant can survive restarts. For a remembered connection, Companion stores the origin and a SHA-256 hash of the token in `~/Humanoit/PrivateAssets/Companion/connections.json`. This browser keeps the encrypted token in the site’s IndexedDB and checks it with Companion before use. Turning off remembering removes both saved records and leaves a temporary session in memory. Temporary sessions end on disconnect, page exit, Companion restart or after twelve hours. URLs and projects never include the grant. Approval grants the trusted editor access to all companion services, including provider settings. It does not authorize an MCP assistant to use them.

Preview workers use a dedicated [message channel](../src/platform/companion.js) to ask the owning tab for cloth jobs. The tab transfers the progress stream and keeps the grant. An automatic cache miss cannot open an installation dialog. [MCP](browser-and-mcp.md) has a separate one-time code and listener on port 5867, 15867 or 25867. The copied instructions include the installed executable and script paths, editor origin, selected port and guide URI. The agent gets only the editor tools exposed by the chosen session.

## Railway releases

Run the release from a trusted maintainer checkout on your own machine. The ordinary `build:web` and `dev` workflows stay self-contained. They never call Railway.

1. Install dependencies with `npm ci`. Run `npm run publish:companion -- --dry-run` to build and audit the release without contacting Railway.
2. The first time on a new computer, sign in with `railway login` and run `railway link --project Humanoit --environment production` in this checkout. The private [Railway bucket](https://docs.railway.com/storage-buckets) is named `companion`. Keep credentials out of files, including local dotenv files.
3. Run `npm run publish:companion`. The script builds for `https://humanoit.dev` and the supported localhost origins, audits the editor and ZIP, then reads credentials from the local Railway CLI into memory. It uploads only the versioned CLI ZIP, checks a fresh download against the local size and SHA-256, and prepares `output/railway/`. Repeating the command verifies an existing object instead of overwriting it. The script never deploys a website or changes DNS.
4. Run `npm run preview:railway` and open [the private preview](http://localhost:5872/editor). It serves the prepared editor on loopback and signs requests for that build’s ZIP. Restart the preview after publishing a new build. To test first use on a Mac with port 5868 free, run `node scripts/qa/companion-command.mjs --railway` in a second terminal.

The ZIP excludes native launchers, model packs, projects and credentials. Node.js and Python tools may add separate downloads. The editor manifest pins the release. A copied command always starts at the editor’s own address and follows at most one HTTPS redirect. The server generates a [five-minute download link](https://docs.railway.com/storage-buckets/uploading-serving) only for that manifest’s ZIP. Do not log or save signed URLs.

### Hosting the prepared editor

For a separately authorized site deployment, use only `output/railway/` as the Docker build context. It contains the Dockerfile, the server with its signer, the public editor files and the manifest. Keep the bucket private. Enable read-only credentials in Railway and reference them in the site service’s runtime variables. Use the bucket’s actual URL style, normally `virtual`.

| Service variable | Railway value |
| --- | --- |
| `AWS_ENDPOINT_URL` | `${{companion.ENDPOINT}}` |
| `AWS_S3_BUCKET_NAME` | `${{companion.BUCKET}}` |
| `AWS_DEFAULT_REGION` | `${{companion.REGION}}` |
| `AWS_S3_URL_STYLE` | `virtual` |
| `AWS_ACCESS_KEY_ID` | `${{companion.READ_ONLY_ACCESS_KEY_ID}}` |
| `AWS_SECRET_ACCESS_KEY` | `${{companion.READ_ONLY_SECRET_ACCESS_KEY}}` |

Keep previous versioned objects while earlier site builds are in use. A rollback uses the earlier site image with its matching manifest. The browser, installer and published source never need a Railway login.

For the official site, see [usage reporting](usage.md) for the persistent volume, dashboard password and launch checks. This configuration belongs to the web service only.

## Build and verify

Run `npm ci` and prepare the [private preview directory](packages.md#browser-preview). For a local preview, run `npm run build:web` followed by `npm run preview:web`. For features that need Companion, start `npm run companion` on the computer running the browser. Companion accepts HTTP on localhost or 127.0.0.1 at ports 5848, 5850 and 5872 by default. Keep port 5868 on loopback.

For a static container preview, run these commands from the repository root.

```sh
npm run build:web
docker build -f deploy/Dockerfile.web -t humanoit-web .
docker run --rm -p 127.0.0.1:5850:8080 humanoit-web
```

Open [the editor](http://127.0.0.1:5850/editor) on the host. The [Dockerfile](../deploy/Dockerfile.web) runs `node deploy/web.mjs` with `HUMANOIT_WEB_HOST=0.0.0.0` and `PORT=8080` inside the container. Use that same entry point and environment for a custom image. Both `npm run dev` and `npm run preview:web` serve private preview files and always bind to loopback.

The static container serves the interface only. Loading a character requires [separately configured data sources](packages.md#release-configuration). Keep private preview files out of the image. For a hosted build, specify the dedicated site's exact HTTPS origin without a path or trailing slash.

```sh
HUMANOIT_EDITOR_ORIGIN=https://editor.example npm run build:web
```

The web build stages only approved service files, dependencies and notices. It emits a versioned archive and a manifest under `output/web/companion/`. Serve these with the editor from the same origin. The browser constructs the command locally from its own origin and validated package metadata. The local `npm run dev` build clears any deployment-specific origin.

The separate `npm run build:companion` target still builds optional native launchers with pinned Node runtimes under `output/companion/`. The website does not include these. Set the deployed site's CSP to permit the loopback destinations in [the preview server](../deploy/web.mjs) and keep the approval popup's opener relationship intact.

Run `node --test tests/companion/*.test.mjs`, then `npm run test:packages` and `npm run test:web` sequentially. For the optional Chrome worker and provider tests set `COMPANION_BROWSER=1`. The web test uses isolated folders and needs free loopback port 5868 and an available MCP port. It runs native probes with sample data and does not submit paid jobs.

On macOS with the default local editor running and port 5868 free, run `node scripts/qa/companion-command.mjs`. This test checks the copied command against an independent local build, runs it in a temporary home, approves a test tab and stops at the download review. It then stops Companion, restarts the same release and verifies that the editor reconnects and reloads without a second approval.

To repeat the browser test with a trusted extracted native package, set `HUMANOIT_QA_RUNTIME` to its absolute runtime directory. On Mac this is `Humanoit Companion.app/Contents/Resources/runtime`. On Windows it is the extracted `Humanoit Companion` folder. Run `npm run test:web` from the checkout. The test starts both the service process and MCP server with the shipped Node executable while leaving the desktop launcher closed.

### Public release work

The optional native Mac builds use ad hoc signatures. Complete [Developer ID signing and notarization](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution) and test on clean Macs before distributing those launchers. The Windows package is a portable developer build. Verify setup, CPU and CUDA execution on Windows and prepare a signed launcher before a general release. Repeat the approval and download tests on the actual HTTPS origin. Complete the [asset and license review](../LICENSES.md) before publishing.
