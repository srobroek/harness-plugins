# chezmoi

The `chezmoi-editor` skill: edit chezmoi-managed files at their source, because the next
`chezmoi apply` overwrites a live target from source. Resolve the source path with
`chezmoi source-path <target>`. The plugin refuses no write; it only supplies the skill.

Ported from the omp-plugins `chezmoi` plugin, minus its write guard.

## Install
Install the Pi package from npm:

```sh
pi install npm:@srobroek/pi-chezmoi-editor
```

```sh
opencode plugin add 'github:srobroek/harness-plugins::path:plugins/chezmoi/opencode'
```

Claude Code install the skill from this repository's marketplace:

```sh
claude plugin install chezmoi@harness-plugins
```

The plugin ships no extension or hook on any harness.

The plugin registers the `chezmoi-editor` skill from
`skills/chezmoi-editor/SKILL.md` unless a skill with that id already exists. The
skill links to `references/conventions.md` for source-file naming prefixes.
