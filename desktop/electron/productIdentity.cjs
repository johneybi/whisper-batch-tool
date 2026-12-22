const fs = require("node:fs");
const path = require("node:path");

const PRODUCT_NAME = "SOROK";
const PROFILE_NAME = "Whisper Studio";
const LEGACY_PROFILE_NAME = "whisper-batch-transcriber-desktop";

function configureProductStorage(app, platform = process.platform) {
  const appData = process.env.WHISPER_DESKTOP_ISOLATED_DEV === "1"
    ? path.resolve(__dirname, "..", "..", ".native-build", "desktop-profile")
    : app.getPath("appData");
  const currentProfile = path.join(appData, PROFILE_NAME);
  const legacyProfile = path.join(appData, LEGACY_PROFILE_NAME);
  const useLegacyProfile = !fs.statSync(currentProfile, { throwIfNoEntry: false })?.isDirectory()
    && fs.statSync(legacyProfile, { throwIfNoEntry: false })?.isDirectory();
  const profilePath = useLegacyProfile ? legacyProfile : currentProfile;

  fs.mkdirSync(profilePath, { recursive: true });
  app.setPath("userData", profilePath);
  app.setPath("sessionData", profilePath);

  if (platform === "darwin" || platform === "linux") {
    // Electron 39 reads the app name for OS encryption before will-finish-launching.
    app.setName(useLegacyProfile ? LEGACY_PROFILE_NAME : PROFILE_NAME);
    app.prependOnceListener("will-finish-launching", () => app.setName(PRODUCT_NAME));
  }
}

module.exports = { PRODUCT_NAME, configureProductStorage };
