import { describe, expect, it } from 'vitest';
import { delimitedKind, fileIconKind, filePreviewKind, isOfficeFile, uploadMime } from './filePreview.js';

const k = (mime: string, filename: string, isImage = false) => filePreviewKind({ mime, filename, isImage });

describe('Dateivorschau (0.91)', () => {
  it('erkennt Office-Dokumente über Typ oder Endung', () => {
    expect(k('application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'Bericht.docx')).toBe('office');
    expect(k('application/zip', 'Tabelle.xlsx')).toBe('office');
    expect(k('application/octet-stream', 'Folien.pptx')).toBe('office');
    expect(k('application/msword', 'alt.doc')).toBe('office');
    expect(k('', 'brief.odt')).toBe('office');
    expect(k('application/vnd.ms-excel', 'export')).toBe('office');
    expect(isOfficeFile({ mime: 'application/octet-stream', filename: 'Präsentation.key' })).toBe(true);
    expect(isOfficeFile({ mime: 'application/zip', filename: 'archiv.zip' })).toBe(false);
  });

  it('Audio und Video, auch ohne Typ', () => {
    expect(k('video/mp4', 'clip.mp4')).toBe('video');
    expect(k('video/quicktime', 'IMG_0001.MOV')).toBe('video');
    expect(k('application/octet-stream', 'clip.webm')).toBe('video');
    expect(k('audio/mpeg', 'podcast.mp3')).toBe('audio');
    expect(k('', 'memo.m4a')).toBe('audio');
  });

  it('Bilder nur nach Verarbeitung, PDF, Text; HTML und SVG nie', () => {
    expect(k('image/png', 'a.png', true)).toBe('image');
    expect(k('image/heic', 'a.heic')).toBe('none');
    expect(k('application/pdf', 'a.pdf')).toBe('pdf');
    expect(k('application/octet-stream', 'a.pdf')).toBe('pdf');
    expect(k('text/plain', 'notiz.txt')).toBe('text');
    expect(k('application/json', 'daten.json')).toBe('text');
    expect(k('application/octet-stream', 'skript.py')).toBe('text');
    expect(k('text/html', 'seite.html')).toBe('none');
    expect(k('text/plain', 'seite.html')).toBe('none');
    expect(k('image/svg+xml', 'logo.svg')).toBe('none');
    expect(k('application/x-7z-compressed', 'a.7z')).toBe('none');
  });

  it('Typ beim Hochladen: allgemeine Angaben aus der Endung ergänzen', () => {
    expect(uploadMime('application/zip', 'Bericht.docx')).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    expect(uploadMime('', 'clip.mov')).toBe('video/quicktime');
    expect(uploadMime('application/octet-stream', 'ton.mp3')).toBe('audio/mpeg');
    expect(uploadMime('', 'notiz.md')).toBe('text/plain');
    expect(uploadMime('application/zip', 'archiv.zip')).toBe('application/zip');
    expect(uploadMime('video/mp4', 'x.mov')).toBe('video/mp4');
    expect(uploadMime(undefined, 'unbekannt')).toBe('application/octet-stream');
    expect(uploadMime('', 'IMG_4711.HEIC')).toBe('image/heic');
  });

  it('Tabellen und Symbole', () => {
    expect(delimitedKind({ mime: 'text/csv', filename: 'a.csv' })).toBe(',');
    expect(delimitedKind({ mime: 'text/plain', filename: 'a.tsv' })).toBe('\t');
    expect(delimitedKind({ mime: 'text/plain', filename: 'a.txt' })).toBeNull();
    expect(fileIconKind({ mime: 'application/zip', filename: 'a.xlsx', isImage: false })).toBe('sheet');
    expect(fileIconKind({ mime: '', filename: 'a.odp', isImage: false })).toBe('slides');
    expect(fileIconKind({ mime: 'application/msword', filename: 'a.doc', isImage: false })).toBe('word');
    expect(fileIconKind({ mime: 'application/zip', filename: 'a.zip', isImage: false })).toBe('archive');
  });
});
