# Contributing to Signals & Sorcery

Thank you for your interest in contributing to Signals & Sorcery! This guide will help you get started.

## 🚨 IMPORTANT: Read First

**Before modifying or adding tools, read [Tool architecture](#tool-architecture).**

The project uses a smart router to handle LLM provider tool limits. Incorrect tool placement will break multi-step operations.

## Tool architecture

- Define a tool in its feature module. Register its category and scope in [the tool registry setup](src/main/tools/register-all-tools.ts).
- Update [the Core project tool classification](src/main/tools/tool-core-classification.ts). Provide a Core handler when the classification routes the tool to Core.
- Declare prerequisites with [the prerequisite helpers](src/main/tools/lib/prereq-helpers.ts), then run `npm run generate:prereq-graph` after changing them.

## Getting Started

Follow the [source compile instructions](../README.md#compile-from-source) to install the pinned workspaces and application dependencies. Run app commands from `sas-app`.

1. Make a focused change on a feature branch.
2. Run the [synthetic source tests](../README.md#run-synthetic-tests) and checks for the files you changed.
   Whole-project type checking requires the matching generated declarations and test fixtures.
3. Open a pull request and list the checks you ran.

## Areas for Contribution

### 1. New DSL Tools
- Follow the [tool architecture](#tool-architecture) when adding a tool.
- Place tools in correct category files
- Define tool relationships for multi-step operations
- Update category keywords in router
- Add comprehensive tests

### 2. Platform Support
- Windows support implementation
- Linux support implementation
- Platform-specific installers
- Cross-platform testing

### 3. UI/UX Improvements
- React components in `src/renderer/`
- Tailwind CSS styling following the [UI Style Guide](../docs/UI-STYLE-GUIDE.md) (White, Grey, Brass, and Green/Jade semantic tokens)
- Accessibility enhancements
- Dark theme contrast and polish

### 4. Documentation
- User guides and tutorials
- API documentation
- Video tutorials
- Translation to other languages

### 5. Testing
- Increase test coverage
- E2E test scenarios
- Performance benchmarks
- Integration tests

## Code Style

### TypeScript/JavaScript
- Use TypeScript for new code
- Follow existing patterns in codebase
- Use meaningful variable names
- Add JSDoc comments for public APIs

### React Components
- Functional components with hooks
- Props validation with TypeScript
- Consistent file naming (PascalCase for components)
- Co-locate related files

### Commits
- Clear, descriptive commit messages
- Reference issues when applicable
- Keep commits focused and atomic
- Format: `type: description (#issue)`

Types: `feat`, `fix`, `docs`, `style`, `refactor`, `test`, `chore`

## Testing

Complete the [workspace and application installs](../README.md#compile-from-source), then run `npm run test:source` from `sas-app` to run both supported source suites. The suites create their own synthetic fixtures.

To run just the synth history suite:

```sh
node ./node_modules/jest/bin/jest.js --runInBand --runTestsByPath src/plugins/sdk/__tests__/synth-history-continuous.test.tsx
```

To run just the stem model setup suite:

```sh
node ./node_modules/jest/bin/jest.js --runInBand --runTestsByPath src/main/services/__tests__/stem-model-setup.test.ts
```

The broad `npm test` suite needs producer inputs. Electron end-to-end tests require a matching runnable app and its runtime inputs.

### Writing Tests
- Add tests for new features
- Maintain existing test coverage
- Use descriptive test names
- Test edge cases

## Pull Request Process

1. **Update Documentation**: Document new features or changes
2. **Add Tests**: Include tests for your changes
3. **Run the tests**: No checks run by themselves on GitHub. Run `npm run test:source` and the suites of what you changed, and name them with their result
4. **Clear Description**: Explain what, why, and how
5. **Link Issues**: Reference related issues
6. **Review Ready**: Mark as ready for review when complete

### PR Template
```markdown
## Description
Brief description of changes

## Type of Change
- [ ] Bug fix
- [ ] New feature
- [ ] Breaking change
- [ ] Documentation update

## Testing
- [ ] Tests pass locally
- [ ] Added new tests
- [ ] Updated documentation

## Related Issues
Fixes #(issue number)
```

## Development Tips

### Smart Router
When adding tools, understand the router:
- Max 128 tools per LLM request
- Tools must be in correct categories
- Define relationships for chaining
- Test with different LLM providers

### Agent tools
- One registry: `src/main/tools/register-all-tools.ts` is the authoritative tool list
- Served three ways from it: the HTTP API (`sas` CLI), the in-app chat, and the native MCP server (`src/main/mcp-server`)
- Test a new tool headless through the CLI as well as through the UI

### Debugging
```bash
# Enable debug logging
VITE_LOG_LEVEL=debug npm run dev

# Electron DevTools
# Cmd+Option+I (Mac) or Ctrl+Shift+I (Windows/Linux)
```

## Security

- Never commit API keys or secrets
- Validate all user inputs
- Sanitize file paths
- Use secure IPC communication
- Follow Electron security best practices

## Community

### Getting Help
- Check existing issues first
- Join our [Discord](https://discord.gg/UcHCjfpRkV)
- Ask in discussions
- Be respectful and patient

### Code of Conduct
- Be respectful and inclusive
- Welcome newcomers
- Provide constructive feedback
- Focus on what's best for the community

## Recognition

Contributors will be:
- Added to AUTHORS file
- Mentioned in release notes
- Credited in documentation

## License

By contributing, you agree that your contributions will be licensed under GPL-3.0-only, the [Lab licence](../LICENSE).

---

Thank you for contributing to Signals & Sorcery! 🎵