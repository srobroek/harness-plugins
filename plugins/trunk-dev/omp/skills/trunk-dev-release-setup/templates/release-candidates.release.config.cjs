// semantic-release config for release slices on GitLab (trunk-dev-release-setup,
// references/release-candidates.md). Copy it to release.config.cjs.
// main cuts candidates (vX.Y.Z-rc.N) and commits the synced versions and changelog.
// stable, which only fast-forwards to main, publishes vX.Y.Z without a commit of its own.
// Tested with semantic-release 25.0.9, conventional-changelog-conventionalcommits 9,
// @semantic-release/changelog 6, @semantic-release/exec 7 and @semantic-release/git 10.
// Replace sync-version with the repository's version sync script, list every manifest it
// writes in assets, and add the build of any published artifact to prepareCmd.
// The release commit carries no skip-CI marker: promotion pushes it to stable, and a
// marker would skip the stable pipeline. The CI rule on main skips release commits.
const branch = process.env.CI_COMMIT_BRANCH ?? process.env.RELEASE_BRANCH ?? "";
const onStable = branch === "stable";

module.exports = {
  branches: ["stable", { name: "main", prerelease: "rc" }],
  preset: "conventionalcommits",
  plugins: [
    "@semantic-release/commit-analyzer",
    "@semantic-release/release-notes-generator",
    ...(onStable ? [] : [["@semantic-release/changelog", { changelogFile: "CHANGELOG.md" }]]),
    ["@semantic-release/exec", { prepareCmd: "node sync-version.cjs ${nextRelease.version}" }],
    ...(onStable
      ? []
      : [["@semantic-release/git", {
          assets: ["CHANGELOG.md", "package.json"],
          message: "chore(release): ${nextRelease.version}",
        }]]),
    "@semantic-release/gitlab",
  ],
};
