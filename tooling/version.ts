export const isVersion = (value: string): boolean => /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/.test(value);

export const compareVersions = (a: string, b: string): number =>
  a.split('.').map(Number).reduce((result, part, index) => result || part - Number(b.split('.')[index]!), 0);

export const nextPatch = (version: string): string => {
  if (!isVersion(version)) throw new Error(`Invalid semantic version: ${version}`);
  const parts = version.split('.').map(Number);
  const next = `${parts[0]!}.${parts[1]!}.${parts[2]! + 1}`;
  if (!isVersion(next)) throw new Error(`Invalid semantic version: ${next}`);
  return next;
};

export const resolveReleaseVersion = (sourceVersion: string): string => {
  const version = process.env.RELEASE_VERSION || sourceVersion;
  if (!isVersion(version)) throw new Error(`Invalid RELEASE_VERSION: ${version}`);
  if (!isVersion(sourceVersion)) throw new Error(`Invalid source package version: ${sourceVersion}`);
  if (compareVersions(version, sourceVersion) < 0) throw new Error(`RELEASE_VERSION cannot be below source package version ${sourceVersion}`);
  return version;
};
