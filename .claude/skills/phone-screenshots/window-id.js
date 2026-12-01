ObjC.import('CoreGraphics');
ObjC.import('Foundation');
function run(argv) {
  const owner = argv[0] || 'Electron';
  const list = ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, 0));
  const out = [];
  for (let i = 0; i < list.count; i++) {
    const w = list.objectAtIndex(i);
    const name = ObjC.unwrap(w.objectForKey('kCGWindowOwnerName'));
    if (name !== owner) continue;
    const layer = ObjC.unwrap(w.objectForKey('kCGWindowLayer'));
    if (layer !== 0) continue;
    const b = w.objectForKey('kCGWindowBounds');
    out.push([ObjC.unwrap(w.objectForKey('kCGWindowNumber')), ObjC.unwrap(b.objectForKey('Width')), ObjC.unwrap(b.objectForKey('Height')), ObjC.unwrap(b.objectForKey('X')), ObjC.unwrap(b.objectForKey('Y')), ObjC.unwrap(w.objectForKey('kCGWindowOwnerPID'))].join(' '));
  }
  return out.join('\n');
}
