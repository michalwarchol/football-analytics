import { INestApplication, ValidationPipe } from "@nestjs/common";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import { AllExceptionsFilter } from "./logging/all-exceptions.filter.js";
import { RequestLoggingInterceptor } from "./logging/request-logging.interceptor.js";

export function configureApp(app: INestApplication): void {
  app.setGlobalPrefix("api");
  const origin = process.env.WEB_ORIGIN ?? "http://127.0.0.1:3000";
  app.enableCors({ origin: [origin, "http://localhost:3000", "http://127.0.0.1:3000"] });
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.useGlobalFilters(new AllExceptionsFilter());
  app.useGlobalInterceptors(new RequestLoggingInterceptor());

  const document = SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle("Football Analytics API")
      .setDescription(
        "Private read-only API for pre-match football analytics. Data imports run from the CLI and are not exposed as HTTP commands.",
      )
      .setVersion("0.1.0")
      .build(),
  );
  SwaggerModule.setup("api/docs", app, document);
}
