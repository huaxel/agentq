# Accept help after a CLI command

Make `--help` and `-h` work after a command or subcommand. Help must print
usage and exit successfully without requiring arguments that would otherwise
be mandatory. Preserve rejection of unknown flags; help handling should not
make arbitrary options valid.
