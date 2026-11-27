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

async function findIosProjectPath(rootDir: string): Promise<string | undefined> {
  for (const relDir of ['.', 'ios', 'iosApp']) {
    const dir = path.join(rootDir, relDir);
    const entries = await listDirSafe(dir);
    for (const entry of entries) {
      if (
        entry.endsWith('.xcworkspace') ||
        entry.endsWith('.xcodeproj') ||
        entry === 'project.yml' ||
        entry === 'Package.swift'
      ) {
        return relDir === '.' ? entry : path.posix.join(relDir, entry);
      }
    }
  }
  return undefined;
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
    const iosProjectPath = await findIosProjectPath(rootDir);

    return {
      type: 'react-native',
      platforms,
      name: defaultName,
      rootDir,
      signals: ['package.json:react-native'],
      ios: iosProjectPath ? { projectPath: iosProjectPath } : undefined,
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
    const iosProjectPath = await findIosProjectPath(rootDir);

    return {
      type: 'flutter',
      platforms: ['ios', 'android'],
      name,
      rootDir,
      signals: ['pubspec.yaml:flutter'],
      ios: iosProjectPath ? { projectPath: iosProjectPath } : undefined,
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
  const iosProjectPath = await findIosProjectPath(rootDir);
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
      ios: iosProjectPath ? { projectPath: iosProjectPath } : undefined,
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
      ios: { projectPath: iosProjectPath },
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
      ios: { projectPath: iosProjectPath },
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
