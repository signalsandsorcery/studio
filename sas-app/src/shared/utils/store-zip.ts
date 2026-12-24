/** Names with other letters than ASCII are UTF-8, and the reader is told so. */
const UTF8_NAMES = 0x800;
const LARGEST = 0xffffffff;

/** A ZIP without compression, put together piece by piece: what `add` and `end` answer, in that order, is the file. */
export class StoreZip {
  private readonly directory: Uint8Array<ArrayBuffer>[] = [];
  private offset = 0;

  /** `date`: shown by the system for the files. Without it they have none, and the same content is always the same ZIP. */
  constructor(private readonly date?: Date) {}

  /** The bytes that come before those of the file, which has this size and `crc32`. */
  add(name: string, size: number, sum: number): Uint8Array<ArrayBuffer> {
    const title = new TextEncoder().encode(name);
    const { date } = this;
    const about = new DataView(new ArrayBuffer(26));
    about.setUint16(0, 20, true);
    about.setUint16(2, title.length === name.length ? 0 : UTF8_NAMES, true);
    if (date) {
      about.setUint16(6, (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1), true);
      about.setUint16(8, ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(), true);
    }
    about.setUint32(10, sum, true);
    about.setUint32(14, size, true);
    about.setUint32(18, size, true);
    about.setUint16(22, title.length, true);
    const shared = new Uint8Array(about.buffer);

    const local = new Uint8Array(30 + title.length);
    new DataView(local.buffer).setUint32(0, 0x04034b50, true);
    local.set(shared, 4);
    local.set(title, 30);

    const central = new Uint8Array(46 + title.length);
    const view = new DataView(central.buffer);
    view.setUint32(0, 0x02014b50, true);
    view.setUint16(4, 20, true);
    central.set(shared, 6);
    view.setUint32(42, this.offset, true);
    central.set(title, 46);
    this.directory.push(central);
    this.offset += local.length + size;
    if (this.offset > LARGEST) throw Error('The files are too large for one ZIP.');
    return local;
  }

  /** The list of the files, after the last one. */
  end(): Uint8Array<ArrayBuffer>[] {
    const tail = new DataView(new ArrayBuffer(22));
    tail.setUint32(0, 0x06054b50, true);
    tail.setUint16(8, this.directory.length, true);
    tail.setUint16(10, this.directory.length, true);
    tail.setUint32(12, this.directory.reduce((sum, { length }) => sum + length, 0), true);
    tail.setUint32(16, this.offset, true);
    return [...this.directory, new Uint8Array(tail.buffer)];
  }
}
