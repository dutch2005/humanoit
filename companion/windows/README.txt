Humanoit Companion for Windows

Start and connect
1. Choose Extract All on the ZIP. Keep the extracted files together.
2. Double-click Start Humanoit Companion.cmd. Leave its window open.
3. In the Humanoit editor, choose Connect. Allow local network access if
   prompted. Check the address in the popup and approve only your editor.

Stop and remove
Press Ctrl+C in the companion window or close it. Starting again requires
a new connection. To remove the portable app, delete its extracted folder.
It runs as your user, with its own copy of Node.js. It installs no service.

Optional portrait hair generation (Windows 10 or later, x64)
Connect the editor and open Settings > Integrations > Companion. Choose
Set up hair generation. Review the research-only terms and download sizes
before starting. Python and the required models install in a separate
folder under %USERPROFILE%\Humanoit\Runtimes. Keep Companion running
while it installs and tests the models. Compatible NVIDIA systems can
use CUDA and supported Radeon RX cards use ROCm. Others use the CPU. See the SAFE-Hair notice
in public\licenses for usage restrictions and credits.

Optional cloth baking (Windows x64)
Skip this step if you do not need cloth simulation. Setup requires internet
access, Git for Windows and uv. You do not need Visual Studio.

  https://git-scm.com/download/win
  https://docs.astral.sh/uv/getting-started/installation/

Close the companion and double-click Set Up Cloth Baking.cmd once. Confirm
the download and leave the window open while it installs Python 3.12,
NeDO and its dependencies. Setup tests the CPU solver and selects CUDA
for garments when the local test succeeds. With a supported Radeon RX
card it also installs ROCm (about 1.2 GB). Other PCs can use CPU mode.
Set HUMANOIT_BACKEND=cpu before setup to skip the GPU packages.
When the checks finish, start the companion and connect again.

Humanoit installs into %USERPROFILE%\Humanoit, or into HUMANOIT_HOME if
set. HUMANOIT_HOME must be an absolute path. The solver files stay under
Runtimes\cloth-bake there unless you set FORMA_NEDO_HOME. Installations
from earlier versions keep using %LOCALAPPDATA%\Humanoit. Removing the
portable app leaves your solver files, project data and settings in
place.

To remove the solver files too, delete only the Runtimes and Caches
folders inside the Humanoit folder, and %LOCALAPPDATA%\Humanoit\cloth-bake
and %LOCALAPPDATA%\Humanoit\safe-hair from an earlier version. Do not
delete the whole folder. PrivateAssets and Projects hold your packages
and saved projects, and %LOCALAPPDATA%\Humanoit\api-keys.json holds your
provider keys.
