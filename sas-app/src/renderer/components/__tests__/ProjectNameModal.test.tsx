import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { ProjectNameModal } from '../ProjectNameModal';

describe('ProjectNameModal', () => {
  it('starts empty in create mode, disables submit when blank, and submits trimmed project name', () => {
    const onSubmit = jest.fn();
    const onCancel = jest.fn();
    render(
      <ProjectNameModal
        isOpen
        mode="create"
        onSubmit={onSubmit}
        onCancel={onCancel}
      />,
    );

    const input = screen.getByTestId('new-project-name-input') as HTMLInputElement;
    const submit = screen.getByTestId('new-project-submit-button') as HTMLButtonElement;
    expect(input.value).toBe('');
    expect(submit.disabled).toBe(true);

    fireEvent.change(input, { target: { value: '   ' } });
    expect(submit.disabled).toBe(true);

    fireEvent.change(input, { target: { value: '  Midnight Acid  ' } });
    expect(submit.disabled).toBe(false);

    fireEvent.submit(input.closest('form')!);
    expect(onSubmit).toHaveBeenCalledWith('Midnight Acid');
  });

  it('cancels on Cancel click or Escape without submitting', () => {
    const onSubmit = jest.fn();
    const onCancel = jest.fn();
    render(
      <ProjectNameModal
        isOpen
        mode="create"
        onSubmit={onSubmit}
        onCancel={onCancel}
      />,
    );

    fireEvent.keyDown(screen.getByTestId('new-project-modal'), { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('pre-fills current name in rename mode and only enables submit when name changes', () => {
    const onSubmit = jest.fn();
    render(
      <ProjectNameModal
        isOpen
        mode="rename"
        initialName="Old Sketch"
        onSubmit={onSubmit}
        onCancel={jest.fn()}
      />,
    );

    const input = screen.getByTestId('rename-project-name-input') as HTMLInputElement;
    const submit = screen.getByTestId('rename-project-submit-button') as HTMLButtonElement;
    expect(input.value).toBe('Old Sketch');
    expect(submit.disabled).toBe(true);

    fireEvent.change(input, { target: { value: 'Velvet Horizon' } });
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    expect(onSubmit).toHaveBeenCalledWith('Velvet Horizon');
  });
});
