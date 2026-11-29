import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { DetectedProject, Platform, ProjectType } from '../types.js';

async function readTextIfExists(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

async function readJsonIfExists<T = Record<string, unknown>>(filePath: string): Promise<T | null> {
  const raw = await readTextIfExists(filePath);
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function listDirSafe(dirPath: string): Promise<string[]> {
  try {
    return await readdir(dirPath);
  } catch {
    return [];
  }
}

const AUXILIARY_BUNDLE_SUFFIX_RE =
  /(?:^|[.-])(tests?|uitests?|unit-?tests?|extension|widgets?|share|safari|notification|clip|watch(?:kit)?(?:app|extension)?|stickers?|intents?|today|broadcast|keyboard|messages?)$/i;

function normalizeBundleIdCandidate(raw: string): string | null {
  const trimmed = raw.trim().replace(/^["']|["']$/g, '');
  if (!trimmed || trimmed.includes('$(') || trimmed.includes('${')) {
    return null;
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]*\.[A-Za-z0-9-]+$/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function pickPrimaryBundleId(candidates: Iterable<string>): string | undefined {
  const valid: string[] = [];
  const seen = new Set<string>();
  for (const raw of candidates) {
    const clean = normalizeBundleIdCandidate(raw);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    valid.push(clean);
  }
  if (valid.length === 0) {
    return undefined;
  }
  const primary = valid.filter((id) => !AUXILIARY_BUNDLE_SUFFIX_RE.test(id));
  const pool = primary.length > 0 ? primary : valid;
  pool.sort((a, b) => a.length - b.length || a.localeCompare(b));
  return pool[0];
}

function extractBundleIdsFromPbxproj(content: string): string[] {
  const matches: string[] = [];
  for (const m of content.matchAll(/PRODUCT_BUNDLE_IDENTIFIER\s*=\s*"?([^";\r\n]+)"?\s*;/g)) {
    if (m[1]) matches.push(m[1]);
  }
  return matches;
}

function extractBundleIdsFromProjectYml(content: string): string[] {
  const matches: string[] = [];
  for (const m of content.matchAll(/PRODUCT_BUNDLE_IDENTIFIER\s*:\s*["']?([^"'\s#]+)["']?/g)) {
    if (m[1]) matches.push(m[1]);
  }
  return matches;
}

function extractBundleIdsFromXcconfig(content: string): string[] {
  const matches: string[] = [];
  for (const m of content.matchAll(/^\s*PRODUCT_BUNDLE_IDENTIFIER\s*=\s*([^\s#/]+)/gm)) {
    if (m[1]) matches.push(m[1]);
  }
  return matches;
}

function extractBundleIdsFromInfoPlist(content: string): string[] {
  const matches: string[] = [];
  for (const m of content.matchAll(/<key>\s*CFBundleIdentifier\s*<\/key>\s*<string>([^<]+)<\/string>/g)) {
    if (m[1]) matches.push(m[1]);
  }
  return matches;
}

async function findIosProjectInfo(
  rootDir: string,
): Promise<{ projectPath?: string; bundleId?: string }> {
  let projectPath: string | undefined;
  const bundleCandidates: string[] = [];

  for (const relDir of ['.', 'ios', 'iosApp']) {
    const dir = path.join(rootDir, relDir);
    const entries = await listDirSafe(dir);
    if (entries.length === 0) continue;

    for (const entry of entries) {
      if (
        !projectPath &&
        (entry.endsWith('.xcworkspace') ||
          entry.endsWith('.xcodeproj') ||
          entry === 'project.yml' ||
          entry === 'Package.swift')
      ) {
        projectPath = relDir === '.' ? entry : path.posix.join(relDir, entry);
      }

      if (entry.endsWith('.xcodeproj')) {
        const pbx = await readTextIfExists(path.join(dir, entry, 'project.pbxproj'));
        if (pbx) {
          bundleCandidates.push(...extractBundleIdsFromPbxproj(pbx));
        }
      } else if (entry === 'project.yml') {
        const yml = await readTextIfExists(path.join(dir, entry));
        if (yml) {
          bundleCandidates.push(...extractBundleIdsFromProjectYml(yml));
        }
      } else if (entry.endsWith('.xcconfig')) {
        const xcc = await readTextIfExists(path.join(dir, entry));
        if (xcc) {
          bundleCandidates.push(...extractBundleIdsFromXcconfig(xcc));
        }
      } else if (entry === 'Info.plist') {
        const plist = await readTextIfExists(path.join(dir, entry));
        if (plist) {
          bundleCandidates.push(...extractBundleIdsFromInfoPlist(plist));
        }
      }
    }

    // Check Config/*.xcconfig and one level down for <AppName>/Info.plist
    for (const configSubdir of ['Config', 'Configs', 'Configuration']) {
      const cfgEntries = await listDirSafe(path.join(dir, configSubdir));
      for (const cfgFile of cfgEntries) {
        if (!cfgFile.endsWith('.xcconfig')) continue;
        const xcc = await readTextIfExists(path.join(dir, configSubdir, cfgFile));
        if (xcc) {
          bundleCandidates.push(...extractBundleIdsFromXcconfig(xcc));
        }
      }
    }

    if (bundleCandidates.length === 0) {
      for (const entry of entries) {
        if (entry.startsWith('.') || entry === 'node_modules' || entry === 'Pods' || entry === 'DerivedData' || entry === 'build') {
          continue;
        }
        const nestedPlist = await readTextIfExists(path.join(dir, entry, 'Info.plist'));
        if (nestedPlist) {
          bundleCandidates.push(...extractBundleIdsFromInfoPlist(nestedPlist));
        }
      }
    }
  }

  return {
    projectPath,
    bundleId: pickPrimaryBundleId(bundleCandidates),
  };
}

async function findAndroidGradleInfo(
  rootDir: string,
): Promise<{ gradlePath?: string; packageId?: string; isAndroid: boolean }> {
  const candidates = [
    'app/build.gradle.kts',
    'app/build.gradle',
    'androidApp/build.gradle.kts',
    'androidApp/build.gradle',
    'composeApp/build.gradle.kts',
    'composeApp/build.gradle',
    'android/app/build.gradle.kts',
    'android/app/build.gradle',
    'build.gradle.kts',
    'build.gradle',
  ];

  let gradlePath: string | undefined;
  let packageId: string | undefined;
  let isAndroid = false;

  for (const rel of candidates) {
    const content = await readTextIfExists(path.join(rootDir, rel));
    if (content === null) continue;

    if (
      content.includes('com.android.application') ||
      content.includes('com.android.library') ||
      content.includes('android {') ||
      content.includes('android{')
    ) {
      isAndroid = true;
      gradlePath ??= rel;
    }

    if (!packageId) {
      const appIdMatch =
        content.match(/applicationId\s*(?:=|\s)\s*["']([^"']+)["']/) ??
        content.match(/namespace\s*(?:=|\s)\s*["']([^"']+)["']/);
      if (appIdMatch?.[1]) {
        packageId = appIdMatch[1];
      }
    }
  }

  if (!isAndroid) {
    const manifestCandidates = [
      'AndroidManifest.xml',
      'app/src/main/AndroidManifest.xml',
      'src/main/AndroidManifest.xml',
      'android/app/src/main/AndroidManifest.xml',
    ];
    for (const rel of manifestCandidates) {
      if (existsSync(path.join(rootDir, rel))) {
        isAndroid = true;
        gradlePath ??= rel;
        break;
      }
    }
  }

  if (!isAndroid) {
    if (
      existsSync(path.join(rootDir, 'settings.gradle.kts')) ||
      existsSync(path.join(rootDir, 'settings.gradle'))
    ) {
      isAndroid = true;
      gradlePath ??= existsSync(path.join(rootDir, 'settings.gradle.kts'))
        ? 'settings.gradle.kts'
        : 'settings.gradle';
    }
  }

  return { gradlePath, packageId, isAndroid };
}

interface PackageJsonShape {
  name?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

interface AppJsonShape {
  name?: string;
  expo?: {
    name?: string;
    slug?: string;
    ios?: { bundleIdentifier?: string };
    android?: { package?: string };
  };
}

export async function detectProject(cwd = process.cwd()): Promise<DetectedProject> {
  const rootDir = path.resolve(cwd);
  const pkg = await readJsonIfExists<PackageJsonShape>(path.join(rootDir, 'package.json'));
  const appJson = await readJsonIfExists<AppJsonShape>(path.join(rootDir, 'app.json'));
  const defaultName = (typeof pkg?.name === 'string' && pkg.name.trim()) || path.basename(rootDir);

  const hasDep = (dep: string): boolean =>
    Boolean(pkg?.dependencies?.[dep] || pkg?.devDependencies?.[dep]);

  // 1. Expo
  const appConfigCandidates = [
    'app.config.ts',
    'app.config.js',
    'app.config.mjs',
    'app.config.cjs',
  ];
  let appConfigHasExpo = false;
  let matchedAppConfig: string | undefined;
  for (const rel of appConfigCandidates) {
    const text = await readTextIfExists(path.join(rootDir, rel));
    if (text !== null && /\bexpo\b/.test(text)) {
      appConfigHasExpo = true;
      matchedAppConfig = rel;
      break;
    }
  }

  const hasAppJsonExpo = Boolean(
    appJson && typeof appJson.expo === 'object' && appJson.expo !== null,
  );
  if (hasDep('expo') || hasAppJsonExpo || appConfigHasExpo) {
    const signals: string[] = [];
    if (hasDep('expo')) signals.push('package.json:expo');
    if (hasAppJsonExpo) signals.push('app.json:expo');
    if (matchedAppConfig) signals.push(matchedAppConfig);

    const bundleId = appJson?.expo?.ios?.bundleIdentifier;
    const packageId = appJson?.expo?.android?.package;
    const name =
      (typeof appJson?.expo?.name === 'string' && appJson.expo.name.trim()) || defaultName;

    return {
      type: 'expo',
      platforms: ['ios', 'android'],
      name,
      rootDir,
      signals,
      ios: bundleId ? { bundleId } : undefined,
      android: packageId ? { packageId } : undefined,
    };
  }

  // 2. React Native
  if (hasDep('react-native')) {
    const hasIosDir = existsSync(path.join(rootDir, 'ios'));
    const hasAndroidDir = existsSync(path.join(rootDir, 'android'));
    const platforms: Platform[] =
      hasIosDir && !hasAndroidDir
        ? ['ios']
        : hasAndroidDir && !hasIosDir
          ? ['android']
          : ['ios', 'android'];
    const androidInfo = await findAndroidGradleInfo(rootDir);
    const iosInfo = await findIosProjectInfo(rootDir);

    return {
      type: 'react-native',
      platforms,
      name: defaultName,
      rootDir,
      signals: ['package.json:react-native'],
      ios:
        iosInfo.projectPath || iosInfo.bundleId
          ? {
              ...(iosInfo.projectPath ? { projectPath: iosInfo.projectPath } : {}),
              ...(iosInfo.bundleId ? { bundleId: iosInfo.bundleId } : {}),
            }
          : undefined,
      android:
        androidInfo.packageId || androidInfo.gradlePath
          ? { packageId: androidInfo.packageId, gradlePath: androidInfo.gradlePath }
          : undefined,
    };
  }

  // 3. Flutter
  const pubspec = await readTextIfExists(path.join(rootDir, 'pubspec.yaml'));
  if (pubspec !== null && /^\s*sdk:\s*flutter/m.test(pubspec)) {
    const pubNameMatch = pubspec.match(/^name:\s*([^\s#]+)/m);
    const name = pubNameMatch?.[1]?.trim() || defaultName;
    const androidInfo = await findAndroidGradleInfo(rootDir);
    const iosInfo = await findIosProjectInfo(rootDir);

    return {
      type: 'flutter',
      platforms: ['ios', 'android'],
      name,
      rootDir,
      signals: ['pubspec.yaml:flutter'],
      ios:
        iosInfo.projectPath || iosInfo.bundleId
          ? {
              ...(iosInfo.projectPath ? { projectPath: iosInfo.projectPath } : {}),
              ...(iosInfo.bundleId ? { bundleId: iosInfo.bundleId } : {}),
            }
          : undefined,
      android:
        androidInfo.packageId || androidInfo.gradlePath
          ? { packageId: androidInfo.packageId, gradlePath: androidInfo.gradlePath }
          : undefined,
    };
  }

  // 4. Kotlin Multiplatform (KMP)
  const kmpGradleCandidates = [
    'build.gradle.kts',
    'build.gradle',
    'shared/build.gradle.kts',
    'shared/build.gradle',
    'composeApp/build.gradle.kts',
    'composeApp/build.gradle',
  ];
  const kmpSignals: string[] = [];
  for (const rel of kmpGradleCandidates) {
    const text = await readTextIfExists(path.join(rootDir, rel));
    if (
      text !== null &&
      (text.includes('kotlin("multiplatform")') ||
        text.includes("kotlin('multiplatform')") ||
        text.includes('org.jetbrains.kotlin.multiplatform') ||
        text.includes('kotlin.multiplatform'))
    ) {
      kmpSignals.push(`${rel}:multiplatform`);
    }
  }

  const hasGradleSettings =
    existsSync(path.join(rootDir, 'settings.gradle.kts')) ||
    existsSync(path.join(rootDir, 'settings.gradle'));
  const iosInfo = await findIosProjectInfo(rootDir);
  const iosProjectPath = iosInfo.projectPath;
  const hasIosSubdirProject =
    iosProjectPath !== undefined &&
    (iosProjectPath.startsWith('ios/') || iosProjectPath.startsWith('iosApp/'));

  if (kmpSignals.length > 0 || (hasGradleSettings && hasIosSubdirProject)) {
    if (kmpSignals.length === 0) {
      kmpSignals.push('settings.gradle+iosApp');
    }
    const androidInfo = await findAndroidGradleInfo(rootDir);
    return {
      type: 'kmp',
      platforms: ['ios', 'android'],
      name: defaultName,
      rootDir,
      signals: kmpSignals,
      ios:
        iosInfo.projectPath || iosInfo.bundleId
          ? {
              ...(iosInfo.projectPath ? { projectPath: iosInfo.projectPath } : {}),
              ...(iosInfo.bundleId ? { bundleId: iosInfo.bundleId } : {}),
            }
          : undefined,
      android:
        androidInfo.packageId || androidInfo.gradlePath
          ? { packageId: androidInfo.packageId, gradlePath: androidInfo.gradlePath }
          : undefined,
    };
  }

  // Check native indicators for 5 (native-ios) and 6 (native-android)
  const androidInfo = await findAndroidGradleInfo(rootDir);

  // 5. Native iOS
  if (iosProjectPath && !androidInfo.isAndroid) {
    return {
      type: 'native-ios',
      platforms: ['ios'],
      name: defaultName,
      rootDir,
      signals: [iosProjectPath],
      ios: {
        projectPath: iosProjectPath,
        ...(iosInfo.bundleId ? { bundleId: iosInfo.bundleId } : {}),
      },
    };
  }

  // 6. Native Android
  if (androidInfo.isAndroid && !iosProjectPath) {
    return {
      type: 'native-android',
      platforms: ['android'],
      name: defaultName,
      rootDir,
      signals: [androidInfo.gradlePath ?? 'android'],
      android: {
        packageId: androidInfo.packageId,
        gradlePath: androidInfo.gradlePath,
      },
    };
  }

  // If both exist without KMP/RN/Flutter/Expo signals, treat as kmp if Gradle + iOS, else unknown
  if (androidInfo.isAndroid && iosProjectPath) {
    const type: ProjectType = hasGradleSettings ? 'kmp' : 'unknown';
    return {
      type,
      platforms: ['ios', 'android'],
      name: defaultName,
      rootDir,
      signals: [iosProjectPath, androidInfo.gradlePath ?? 'android'],
      ios: {
        projectPath: iosProjectPath,
        ...(iosInfo.bundleId ? { bundleId: iosInfo.bundleId } : {}),
      },
      android: {
        packageId: androidInfo.packageId,
        gradlePath: androidInfo.gradlePath,
      },
    };
  }

  // 7. Unknown fallback
  return {
    type: 'unknown',
    platforms: ['ios', 'android'],
    name: defaultName,
    rootDir,
    signals: [],
  };
}
