const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const DIRECTORY_TARGETS = ['.next', 'out', '.turbo', '.open-next'];
const TEMP_FIXTURE_MEDIA_EXT_RE = /\.(mp4|m4v|mkv|webm|mov|avi|mp3|m4a|wav|tmp)$/i;

function removeDirRecursive(fullPath, displayTarget) {
  try {
    fs.rmSync(fullPath, { recursive: true, force: true, maxRetries: 3 });
    console.log(`[Clean] Purged ${displayTarget}`);
  } catch {
    // Fallback on Windows if file is locked by OneDrive / background sync
    if (process.platform === 'win32') {
      try {
        execSync(`powershell -Command "Remove-Item -Recurse -Force '${fullPath}' -ErrorAction SilentlyContinue"`, { stdio: 'ignore' });
        console.log(`[Clean] Purged ${displayTarget} via PowerShell fallback`);
      } catch {
        console.warn(`[Clean] Notice: ${displayTarget} is locked by background process.`);
      }
    }
  }
}

/**
 * Removes generated temporary/media files inside tests/fixtures while preserving
 * Git-tracked fixture files such as tests/fixtures/apify_dataset_sample.json.
 */
function cleanTemporaryFixtureArtifacts(fixturesDir) {
  if (!fs.existsSync(fixturesDir)) {
    return 0;
  }

  let removedCount = 0;
  for (const entry of fs.readdirSync(fixturesDir, { withFileTypes: true })) {
    const entryPath = path.join(fixturesDir, entry.name);
    if (entry.isDirectory()) {
      removedCount += cleanTemporaryFixtureArtifacts(entryPath);
      if (fs.readdirSync(entryPath).length === 0) {
        fs.rmdirSync(entryPath);
      }
      continue;
    }

    if (entry.isFile() && TEMP_FIXTURE_MEDIA_EXT_RE.test(entry.name)) {
      fs.rmSync(entryPath, { force: true, maxRetries: 3 });
      removedCount++;
    }
  }

  return removedCount;
}

function cleanWorkspace(rootDir = path.join(__dirname, '..')) {
  for (const target of DIRECTORY_TARGETS) {
    const fullPath = path.join(rootDir, target);
    if (fs.existsSync(fullPath)) {
      removeDirRecursive(fullPath, target);
    }
  }

  const fixturesDir = path.join(rootDir, 'tests', 'fixtures');
  const removedFixtures = cleanTemporaryFixtureArtifacts(fixturesDir);
  if (removedFixtures > 0) {
    console.log(`[Clean] Purged ${removedFixtures} temporary media fixture file(s) from tests/fixtures`);
  }

  console.log('[Clean] Minimum SSD cleanup complete.');
}

if (require.main === module) {
  cleanWorkspace();
}

module.exports = {
  cleanWorkspace,
  cleanTemporaryFixtureArtifacts,
  TEMP_FIXTURE_MEDIA_EXT_RE,
};
