// The SurveyJS part of the claim form (survey-core, survey-react-ui, the map question and the
// file/PDF handlers), loaded on its own so the form shell paints first and this code downloads
// in parallel with the template request. Load it through `loadClaimFormSurvey()`
// (screens/collectionFormSurveyLoader.ts), never import it statically.
import '../lib/here'; // registers the `map-grid-selector` SurveyJS question type

export { Model } from 'survey-core';
export { Survey } from 'survey-react-ui';
export { themeJson } from '@constants/surveyTheme';
export {
  configureFileQuestions,
  createAttachUploadHandler,
  createAttachDownloadHandler,
} from '@constants/surveyDefaultConfig';
export { createAttachPdfPreviewHandler } from '@constants/surveyPdfPreview';
