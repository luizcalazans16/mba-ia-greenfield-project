import { Test } from '@nestjs/testing';
import { WorkerModule } from './worker.module';
import { VideoProcessingService } from './video-processing.service';

describe('WorkerModule', () => {
  it('should compile with database, storage and queue wiring', async () => {
    const module = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();

    expect(module.get(VideoProcessingService)).toBeDefined();
    await module.close();
  }, 30000);
});
