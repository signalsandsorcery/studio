# Signals & Sorcery — single-verb wrappers around per-subproject commands.
# These delegate to the canonical commands documented in each subproject's
# README and CLAUDE.md. Run `make help` to see what's available.

.PHONY: help dev test test-assistant test-stem test-gateway build clean

help:
	@echo "Signals & Sorcery — top-level make targets"
	@echo ""
	@echo "  make dev             Run the desktop app with producer runtime inputs"
	@echo "  make test            Run the two Studio contributor suites"
	@echo "  make test-assistant  Run the two Studio contributor suites"
	@echo "  make test-stem       Build the splitter in its native producer checkout"
	@echo "  make test-gateway    Run Gateway tests with its producer environment"
	@echo "  make build           Build the Studio app and CLI after the source workspace setup"
	@echo "  make clean           Remove sas-app build output"

dev:
	cd sas-app && npm run dev

test: test-assistant

test-assistant:
	cd sas-app && npm run test:source

test-stem:
	cd sas-stem-splitter && ./build.sh

test-gateway:
	cd sas-gateway && .venv/bin/python -m pytest tests/ -v

build:
	cd sas-app && npm run build

clean:
	cd sas-app && npm run clean:dist
