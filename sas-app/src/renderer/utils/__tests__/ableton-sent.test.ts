import { abletonSent } from '../ableton-sent';

it('all of it was sent: where it is in Live', () => {
  expect(abletonSent('2 scenes', { warnings: [] })).toMatchObject({ type: 'success', title: 'Sent to Ableton', message: '2 scenes ready. In Ableton: right-click a scene → Import S&S scene.' });
});

it('what was not sent is named, and the notice stays until it is closed', () => {
  expect(abletonSent('3 tracks', { warnings: ['"Pad" is muted, so its audio is not sent.', '"Lead" too.'] })).toEqual({
    type: 'warning', title: 'Sent to Ableton, but not everything', duration: 0,
    message: '3 tracks ready. In Ableton: right-click a scene → Import S&S scene. "Pad" is muted, so its audio is not sent. "Lead" too.',
  });
});
