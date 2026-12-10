import { buildAttachmentDisposition } from './content-disposition.util';

describe('buildAttachmentDisposition', () => {
  it('should keep a plain name as is', () => {
    expect(buildAttachmentDisposition('clip.mp4')).toBe(
      `attachment; filename="clip.mp4"; filename*=UTF-8''clip.mp4`,
    );
  });

  it('should not let quotes break the header', () => {
    const header = buildAttachmentDisposition('aula "1".mp4');

    expect(header).toContain('filename="aula _1_.mp4"');
    expect(header).toContain("filename*=UTF-8''aula%20%221%22.mp4");
  });

  it('should percent-encode non-ASCII names in filename*', () => {
    const header = buildAttachmentDisposition('vídeo.mp4');

    expect(header).toContain('filename="v_deo.mp4"');
    expect(header).toContain("filename*=UTF-8''v%C3%ADdeo.mp4");
  });
});
