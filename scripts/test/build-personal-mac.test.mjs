import { describe, expect, it } from "vitest";
import { resolveDesktopProductFlavor } from "../../packages/desktop/scripts/desktop-product-identity.mjs";
import { personalEnv, personalInfo, checkShell, isRunning } from "../build-personal-mac.mjs";

describe("personal macOS packaging", () => {
  const release = {
    CFBundleIdentifier: "dev.zcode.app",
    CFBundleName: "ZCode",
    CFBundleShortVersionString: "1.2.3",
    CFBundleExecutable: "ZCode",
    CFBundleURLTypes: [{}],
    CFBundleDocumentTypes: [{}],
  };

  it("uses preview update policy with production services", () => {
    expect(resolveDesktopProductFlavor(personalEnv)).toBe("preview");
    expect(personalEnv.ZCODE_ENV).toBe("production");
    expect(personalEnv.ZCODE_PERSONAL_MAC).toBe("1");
    expect(personalEnv.ZCODE_AUTO_UPDATE).toBe("0");
  });

  it("detects the renamed process as well as helpers without matching stock ZCode", () => {
    const app = "/Applications/ZCode Personal.app";
    expect(isRunning("ZCode Personal\n", app)).toBe(true);
    expect(
      isRunning(app + "/Contents/Frameworks/ZCode Helper.app/Contents/MacOS/ZCode Helper", app),
    ).toBe(true);
    expect(isRunning("ZCode\n/Applications/ZCode.app/Contents/MacOS/ZCode", app)).toBe(false);
  });

  it("rebuilds from Personal and requires an explicit vendor seed for a first install", () => {
    const personal = personalInfo(release, "header");
    expect(() => checkShell(personal, "1.2.3")).not.toThrow();
    expect(() => checkShell(personal, "2.0.0")).toThrow();
    expect(() => checkShell(release, "1.2.3")).toThrow();
    expect(() => checkShell(personal, "1.2.3", true)).toThrow();
  });

  it("rejects a mismatched or unrelated first-install runtime", () => {
    expect(() => checkShell(release, "1.2.3", true)).not.toThrow();
    expect(() => checkShell(release, "1.2.4", true)).toThrow();
    expect(() => checkShell({ ...release, CFBundleIdentifier: "other" }, "1.2.3", true)).toThrow();
  });

  it("keeps launch services with the original and binds integrity to the new archive", () => {
    const result = personalInfo(release, "header");
    expect(result.CFBundleIdentifier).toBe("dev.zcode.personal");
    expect(result.CFBundleName).toBe("ZCode");
    expect(result.CFBundleDisplayName).toBe("ZCode Personal");
    expect(result.CFBundleExecutable).toBe("ZCode");
    expect(result.CFBundleURLTypes).toBeUndefined();
    expect(result.CFBundleDocumentTypes).toBeUndefined();
    expect(release.CFBundleURLTypes).toHaveLength(1);
    expect(result.ElectronAsarIntegrity["Resources/app.asar"].hash).toMatch(/^[a-f0-9]{64}$/);
    expect(result.ElectronAsarIntegrity).not.toEqual(
      personalInfo(release, "other").ElectronAsarIntegrity,
    );
  });
});
